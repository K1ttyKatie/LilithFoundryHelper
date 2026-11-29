/**
 * Pure domain model for Loose Root Document Sorter.
 */

export const SORTABLE_DOC_TYPES = Object.freeze([
  { key: "Actor", label: "Actors", collectionName: "actors" },
  { key: "Item", label: "Items", collectionName: "items" },
  { key: "Scene", label: "Scenes", collectionName: "scenes" },
  { key: "JournalEntry", label: "Journal Entries", collectionName: "journal" },
  { key: "Macro", label: "Macros", collectionName: "macros" }
]);

/**
 * Build preview rows for all unfoldered root-level documents.
 */
export function buildRootSorterPreview(docs, previousRows = []) {
  const prevById = new Map(previousRows.map((r) => [r.id, r]));
  return (docs ?? [])
    .filter((doc) => !doc.folder)
    .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")))
    .map((doc) => {
      const prev = prevById.get(doc.id);
      return {
        id: doc.id,
        name: doc.name,
        img: doc.img || "icons/svg/mystery-man.svg",
        subtype: doc.type || "",
        included: prev ? prev.included : true
      };
    });
}
