# Combat Encounter Simulator — Verification, Security & Runtime Checklist

**Target Pair:** Foundry VTT `14.371` + Pathfinder 2e `8.7.2` (`42040d8b7850e7a99389887e2e0d8ae166b08815`)

---

## 1. Automated Verification Layers

| Layer | Command | Scope & Guarantees | Status |
|---|---|---|---|
| **ESM Syntax Gate** | `npm run check:syntax` | Parses every `.mjs` file across `scripts/`, `tests/`, and `tools/` via `node --check` (60 `.mjs` files). | **PASS** (exit `0`) |
| **Deterministic Kernel & Rules Unit Suite** | `npm test` (`tests/combat-simulator.test.mjs`) | Exercises all 20 d20 faces across DC boundaries, flat-check endpoints (`<=1`, `>=21`), typed modifier stacking, 400-pair fortune/misfortune, bounded dice AST & malicious input rejection, exact convolution EV (`1d6` vs res 3 = `1.0`), Remaster & per-instance IWR, critical-hit immunity + deadly/fatal, physical & cantrip Shield Block, Elite/Weak `±2`/`±4` & canonical reversal, Encounter XP & out-of-range incompleteness, initiative & dying turn reorder, conditions, weapons/reload/range, spell slots/signature/focus, class compound actions (*Double Slice*, *Vicious Swing*, *Flurry*, *Rage*, *Champion Reaction*, *Exploit Vulnerability*, *Spellstrike*), monster *Grab*/*Regeneration*, 2D grid flanking & Reactive Strike disruption. | **PASS** (`53 / 53` module tests, `0` failed) |
| **Property, Statistical & Read-Only Security Suite** | `npm test` | Verifies zero mutations on spy-wrapped Actor/Item/Token/Combat/Settings/Chat mocks, input snapshot deep-equality before/after, chunk-size seed invariance, deterministic sample-log replay, Wilson 95% CIs, AbortSignal cancellation, HTML escaping against XSS payloads in actor/item names, and throughput benchmarks across `1v1`, `4v4`, and `4v12` fixtures. | **PASS** (`53 / 53` module tests, `0` failed) |
| **Foundry v14 Package & API Audit** | `npm run build:zip` | Stages clean runtime files (`module.json`, `scripts`, `styles`, `templates`, `lang`), runs `.agents/skills/foundry-v14-pf2e-module-engineer/scripts/module_tool.py check` (68 runtime files) and `audit_api.py --strict` (`0` findings), and builds `releases/lilith-helper-module.zip` (`SHA-256: d0bd5b5929494c26f2fc685781e98b371b3da55de382d06159c81e6969a70795`). | **PASS** (exit `0`) |

---

## 2. Measured Throughput, Memory & Cancellation Benchmarks

Measured on Node.js (`runMonteCarloSimulation`, `chunkSize: 25`, deterministic seed `20260417`) across `200`, `500`, `1000`, and `2000` trials:

| Fixture Scenario | Spatial Mode | 200 Trials | 500 Trials | 1000 Trials | 2000 Trials | Sustained Throughput |
|---|---|---:|---:|---:|---:|---:|
| **1v1 Duel** (Fighter vs Elite Orc Brute) | `grid-2d` (5-ft squares) | `280.2 ms` | `568.6 ms` | `1121.4 ms` | `2133.8 ms` | `714–937 trials/s` |
| **4v4 Spell & Condition Heavy** (Fighter, Cleric, Wizard, Rogue vs Ogre Boss, 2 Orcs, Cultist Caster) | `grid-2d` (5-ft squares) | `959.9 ms` | `2345.6 ms` | `5626.2 ms` | `9600.2 ms` | `178–213 trials/s` |
| **4v12 Horde** (4-PC Party vs 12 Weak Orc Skirmishers) | `grid-2d` (5-ft squares) | `400.0 ms` | `958.1 ms` | `1889.1 ms` | `3827.2 ms` | `500–529 trials/s` |
| **12v12 Large Skirmish** (12 Fighters vs 12 Orc Brutes) | `lane-1d` (fast lane) | `203.8 ms` | `460.5 ms` | `911.3 ms` | `1860.0 ms` | `982–1097 trials/s` |

- **AbortSignal Cancellation Latency (`4v12`, 2000-trial batch):** `6.57 ms` from `controller.abort()` to clean resolution (`cancelled: true`, `completedTrials: 75 / 2000`, partial summary & Wilson CIs preserved).
- **Peak Process Memory (RSS across full 14,800-trial multi-scenario sweep):** `939.9 MB`, bounded by `MAX_CACHE_ENTRIES = 2048` on formula/PMF caches and streaming per-trial aggregation (only two trial event logs retained in memory: median outcome + worst-case party loss).

---

## 3. Read-Only & Security Audit Controls

- **Authorization:** Every entry point (`openWorkbench`, `_prepareContext`, `CombatSimulatorController.handleAction`) checks `isAuthorizedGM()`. Non-GM clients receive zero tool context and cannot invoke actions or exports.
- **Zero Side Effects During Simulation:** `extractActorSnapshot` and `runMonteCarloSimulation` never invoke `Document.update`, `Document.create`, `createEmbeddedDocuments`, `Roll.toMessage`, `statistic.roll`, `spell.cast`, `applyDamage`, `Hooks.call`, or `canvas` mutations.
- **Private Sanitized Export:** `_whisperSummaryToChat()` creates a single `ChatMessage` only when explicitly clicked by an authorized GM, sets `whisper` strictly to `[game.user.id]` (never falling back to public chat), and escapes all actor names, labels, seeds, and formulas via `escapeHtml()`.
- **No Dynamic Code Execution:** Neither the dice parser nor any predicate/coverage evaluator uses `eval`, `new Function`, or remote network requests.

---

## 4. Manual Foundry VTT 14.371 / PF2e 8.7.2 Disposable World Checklist

> [!IMPORTANT]
> Automated Node.js unit, property, statistical, and API-audit suites run locally in CI/development, but do **not** substitute for live observation in a licensed Foundry VTT `14.371` + PF2e `8.7.2` runtime. Because no licensed Foundry server is running in this headless workspace, every live-world check below is recorded honestly as **`NOT RUN`** until executed by the GM in a disposable PF2e world.

| Check ID | Procedure in Disposable PF2e 8.7.2 Test World | Expected Observation | Runtime Status |
|---|---|---|---|
| `MANUAL-01` | Log in as GM and as Player; test Scene Control button, `Alt+Shift+L`, and `game.modules.get("lilith-helper-module").api.open("combat-simulator")`. | Opens Workbench to Combat Simulator for GM; rejects Player with localized warning and exposes zero actor data. | **NOT RUN** (no live Foundry instance in workspace) |
| `MANUAL-02` | Search World & Bestiary compendiums; filter by level/source; click `Load Party` and `Selected → Enemy` with linked & unlinked tokens. | Caps visible list at 40 with total-match indicator; imports active `game.actors.party` members; preserves unlinked token deltas without changing canvas selection. | **NOT RUN** |
| `MANUAL-03` | Inspect extracted PC/NPC strikes, AC, saves, spell DC/slots, runes, IWR, and coverage badges against live PF2e 8.7.2 character sheets (including an actor with active *Frightened 1* or *Elite* adjustment). | Matches prepared sheet values without double-counting active condition penalties or double-applying Elite stats. | **NOT RUN** |
| `MANUAL-04` | Toggle `Normal / Elite / Weak`, `×1–12` quantity, custom weapons, spell modes (`Tactical`, `Conserve`, `Cantrips & Focus`, `None`), spatial mode (`2D Grid` vs `1D Lane`), and policies; run 500 and 2000 trials at 30 ft and 60 ft. | UI remains responsive (~60 fps progress updates); `Cancel` halts promptly and displays partial `n` cleanly; identical seed reproduces exact numbers and representative logs. | **NOT RUN** |
| `MANUAL-05` | Test `Whisper Summary to GM Chat`, switch Workbench tabs (`Scaler` ↔ `Combat Simulator`), test `Compact` density, light/dark themes, 360 px narrow width, and keyboard `Tab`/`Enter`/`Space` navigation. | Whisper visible only to GM with escaped HTML; state persists across tab switches; closing window mid-run aborts cleanly; original World/Compendium documents have 0 diffs before/after. | **NOT RUN** |
