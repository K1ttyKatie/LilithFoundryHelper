/**
 * Pure domain model for Mass Image-to-NPC Importer.
 */
import { IMAGE_EXTENSIONS } from "../core/constants.mjs";
import { normalizeFoundryDataPath } from "./folder-utils.mjs";

export { normalizeFoundryDataPath };

export function filterImageFiles(files) {
  return (files ?? []).filter((file) => {
    const lower = String(file ?? "").toLowerCase();
    return IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext));
  });
}

export function deriveActorNameFromPath(imgPath, rules = {}) {
  const {
    decodeUri = true,
    stripTokenSuffix = true,
    replaceUnderscores = true,
    titleCase = false,
    prefix = "",
    suffix = ""
  } = rules;

  const rawFile = String(imgPath ?? "").split("/").pop() ?? "";
  let base = rawFile;
  if (decodeUri) {
    try {
      base = decodeURIComponent(base);
    } catch {
      base = base.replace(/%20/g, " ");
    }
  }

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0) base = base.slice(0, dotIdx);

  if (stripTokenSuffix) {
    base = base.replace(/_token$/i, "").replace(/_token/gi, "");
  }
  if (replaceUnderscores) {
    base = base.replace(/[_-]+/g, " ");
  }
  base = base.replace(/\s+/g, " ").trim();

  if (titleCase && base) {
    base = base.replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  const composed = `${prefix}${base}${suffix}`.replace(/\s+/g, " ").trim();
  return composed || "Unnamed NPC";
}

/**
 * Build interactive preview rows from discovered image paths.
 * Preserves manual edits if previousRows is supplied.
 */
export function buildImporterPreview(imagePaths, rules = {}, existingActorNames = new Set(), previousRows = []) {
  const prevByImg = new Map(previousRows.map((r) => [r.img, r]));
  const existingLower = new Set(Array.from(existingActorNames, (n) => String(n).trim().toLowerCase()));

  const rows = imagePaths.map((img, index) => {
    const prev = prevByImg.get(img);
    const derivedName = deriveActorNameFromPath(img, rules);
    const name = prev?.customEdited ? prev.name : derivedName;
    return {
      index,
      img,
      filename: String(img).split("/").pop() ?? img,
      name,
      included: prev ? prev.included : true,
      customEdited: Boolean(prev?.customEdited),
      statOverrideMode: prev?.statOverrideMode ?? "default",
      customSourceUuid: prev?.customSourceUuid ?? "",
      customSourceName: prev?.customSourceName ?? "",
      customSourceLevel: prev?.customSourceLevel ?? null,
      duplicateInBatch: false,
      existsInFolder: false
    };
  });

  return annotateImporterDuplicates(rows, existingLower);
}

/**
 * Recompute duplicate flags across included rows and existing folder actors.
 */
export function annotateImporterDuplicates(rows, existingLower = new Set()) {
  const counts = new Map();
  for (const r of rows) {
    if (!r.included) continue;
    const key = String(r.name ?? "").trim().toLowerCase();
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return rows.map((r) => {
    const key = String(r.name ?? "").trim().toLowerCase();
    return {
      ...r,
      invalidName: r.included && key.length === 0,
      duplicateInBatch: r.included && key.length > 0 && (counts.get(key) ?? 0) > 1,
      existsInFolder: r.included && key.length > 0 && existingLower.has(key)
    };
  });
}

/**
 * Compute grid placement coordinates inside a scene rect and normalized SVG preview points.
 */
export function computeImporterPlacement(count, sceneRect, gridSize = 100) {
  if (count <= 0) return { positions: [], cols: 0, rows: 0, svgPoints: [] };
  const safeGrid = Math.max(10, Number(gridSize) || 100);
  const rect = sceneRect ?? { x: 0, y: 0, width: safeGrid * 12, height: safeGrid * 10 };
  const spacing = Math.max(safeGrid, Math.round(safeGrid * 1.5));
  const cols = Math.max(1, Math.min(10, Math.floor((rect.width - safeGrid) / spacing)));
  const rows = Math.ceil(count / cols);

  const positions = [];
  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    positions.push({
      index: i,
      col,
      row,
      x: rect.x + safeGrid + col * spacing,
      y: rect.y + safeGrid + row * spacing
    });
  }

  const svgPoints = positions.map((p) => ({
    index: p.index,
    cx: Math.round(((p.col + 0.5) / Math.max(cols, 1)) * 180 + 10),
    cy: Math.round(((p.row + 0.5) / Math.max(rows, 1)) * 90 + 10)
  }));

  return { positions, cols, rows, svgPoints };
}

/**
 * Resolve the effective stat-mapping source for an importer preview row.
 */
export function resolveRowStatSource(row, { mapStatsEnabled = false, defaultSource = null } = {}) {
  if (!mapStatsEnabled) {
    return { mode: "disabled", uuid: null, name: null, level: null, label: "", isMapped: false };
  }

  const override = row?.statOverrideMode ?? "default";
  if (override === "none") {
    return { mode: "none", uuid: null, name: null, level: null, label: "Blank NPC", isMapped: false };
  }

  if (override === "custom" && row?.customSourceUuid) {
    const lvl = Number.isFinite(Number(row.customSourceLevel)) ? Number(row.customSourceLevel) : null;
    const lvlText = lvl !== null ? ` (Lvl ${lvl})` : "";
    return {
      mode: "custom",
      uuid: row.customSourceUuid,
      name: row.customSourceName || "Custom NPC",
      level: lvl,
      label: `Custom: ${row.customSourceName || "Custom NPC"}${lvlText}`,
      isMapped: true
    };
  }

  if (defaultSource?.uuid) {
    const lvl = Number.isFinite(Number(defaultSource.level)) ? Number(defaultSource.level) : null;
    const lvlText = lvl !== null ? ` (Lvl ${lvl})` : "";
    return {
      mode: "default",
      uuid: defaultSource.uuid,
      name: defaultSource.name || "Default NPC",
      level: lvl,
      label: `Default: ${defaultSource.name || "Default NPC"}${lvlText}`,
      isMapped: true
    };
  }

  return { mode: "unassigned", uuid: null, name: null, level: null, label: "Blank NPC (no default)", isMapped: false };
}

/**
 * Summarize how many included rows will be stat-mapped vs left blank.
 */
export function summarizeImporterStatPlan(rows, { mapStatsEnabled = false, defaultSource = null } = {}) {
  let mappedCount = 0;
  let blankCount = 0;
  let customCount = 0;

  for (const row of rows ?? []) {
    if (!row.included) continue;
    const resolved = resolveRowStatSource(row, { mapStatsEnabled, defaultSource });
    if (resolved.isMapped) {
      mappedCount += 1;
      if (resolved.mode === "custom") customCount += 1;
    } else {
      blankCount += 1;
    }
  }

  return {
    mappedCount,
    blankCount,
    customCount,
    hasAnyMapped: mappedCount > 0
  };
}
