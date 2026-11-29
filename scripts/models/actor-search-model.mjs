/**
 * Pure domain model for Compendium Actor Search & Batch Import.
 */

export function matchesIndexEntry(entry, queryLower) {
  if (!queryLower) return true;
  if (String(entry.name ?? "").toLowerCase().includes(queryLower)) return true;
  if (Array.isArray(entry.traits)) {
    return entry.traits.some((t) => String(t).toLowerCase().includes(queryLower));
  }
  return false;
}

export function matchesDeepActor(doc, queryLower) {
  if (!queryLower) return true;
  const items = Array.isArray(doc.items) ? doc.items : Array.from(doc.items ?? []);
  const itemMatch = items.some(
    (it) =>
      String(it.name ?? "").toLowerCase().includes(queryLower) ||
      String(it.system?.description?.value ?? "").toLowerCase().includes(queryLower)
  );
  if (itemMatch) return true;

  const details = doc.system?.details ?? {};
  return (
    String(details.biography?.value ?? "").toLowerCase().includes(queryLower) ||
    String(details.publicNotes ?? "").toLowerCase().includes(queryLower) ||
    String(details.blurb ?? "").toLowerCase().includes(queryLower)
  );
}

export function filterAndSortActorResults(entries, { minLevel = null, maxLevel = null, sortBy = "level-asc" } = {}) {
  const filtered = entries.filter((entry) => {
    if (minLevel !== null && entry.level !== null && entry.level < minLevel) return false;
    if (maxLevel !== null && entry.level !== null && entry.level > maxLevel) return false;
    return true;
  });

  filtered.sort((a, b) => {
    const lvlA = a.level ?? -99;
    const lvlB = b.level ?? -99;
    switch (sortBy) {
      case "level-desc":
        return lvlB - lvlA || a.name.localeCompare(b.name);
      case "name-asc":
        return a.name.localeCompare(b.name);
      case "name-desc":
        return b.name.localeCompare(a.name);
      case "level-asc":
      default:
        return lvlA - lvlB || a.name.localeCompare(b.name);
    }
  });
  return filtered;
}

/**
 * Mark search results that already have a same-named actor in the target folder.
 */
export function annotateExistingInFolder(results, existingNamesSet) {
  const lowered = new Set(Array.from(existingNamesSet, (n) => String(n).trim().toLowerCase()));
  return results.map((r) => ({
    ...r,
    existsInTarget: lowered.has(String(r.name ?? "").trim().toLowerCase())
  }));
}
