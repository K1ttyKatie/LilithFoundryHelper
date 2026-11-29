/**
 * Shared pure utilities for folder trees, path normalization, and deterministic shuffling.
 */

export function getParentFolderId(folder) {
  if (!folder) return null;
  return folder.folder?.id ?? folder.folder ?? null;
}

/**
 * Collect a folder ID and optionally all descendant folder IDs.
 */
export function collectFolderIds(rootFolderId, allFolders, includeSubfolders = true) {
  const ids = new Set();
  if (!rootFolderId) return ids;
  ids.add(rootFolderId);
  if (!includeSubfolders) return ids;

  const visit = (parentId) => {
    for (const f of allFolders) {
      if (getParentFolderId(f) === parentId && !ids.has(f.id)) {
        ids.add(f.id);
        visit(f.id);
      }
    }
  };
  visit(rootFolderId);
  return ids;
}

/**
 * Build display labels with hierarchy (e.g. "Monsters / Undead") sorted alphabetically.
 */
export function buildFolderOptions(folders) {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const getPath = (folder) => {
    const parts = [folder.name];
    let cur = folder;
    let guard = 0;
    while (cur && guard < 12) {
      const parentId = getParentFolderId(cur);
      if (!parentId || !byId.has(parentId)) break;
      cur = byId.get(parentId);
      parts.unshift(cur.name);
      guard++;
    }
    return parts.join(" / ");
  };

  return folders
    .map((f) => ({ id: f.id, name: f.name, pathLabel: getPath(f) }))
    .sort((a, b) => a.pathLabel.localeCompare(b.pathLabel));
}

/**
 * Normalize a Foundry Data path or pasted Windows path containing "Data\".
 */
export function normalizeFoundryDataPath(rawPath) {
  let clean = String(rawPath ?? "").replace(/\\/g, "/");
  const dataIdx = clean.toLowerCase().indexOf("data/");
  if (dataIdx !== -1) {
    clean = clean.substring(dataIdx + "data/".length);
  }
  return clean.trim().replace(/^\/+|\/+$/g, "");
}

/**
 * Fisher-Yates shuffle returning a new array. Accepts an optional rng() for deterministic tests.
 */
export function shuffleArray(arr, rng = Math.random) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Random integer in [min, max] inclusive.
 */
export function randomInt(min, max, rng = Math.random) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(rng() * (hi - lo + 1)) + lo;
}
