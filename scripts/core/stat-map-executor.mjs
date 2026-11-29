/**
 * Shared Foundry VTT v14 + PF2e Stat-Mapping Document Executor.
 * Used by both PF2e Unified Stat Mapper and Mass Image-to-NPC Importer (optional combined flow).
 */
import { buildStatMappedActorUpdateData, sortItemsParentFirst } from "../models/stat-mapper-model.mjs";

/**
 * Return sorted World Actor entries formatted for source-actor picker lists.
 */
export function getWorldActorSourceEntries() {
  return game.actors
    .map((a) => ({
      uuid: a.uuid,
      id: a.id,
      name: a.name,
      img: a.img || "icons/svg/mystery-man.svg",
      level: Number(a.system?.details?.level?.value ?? 0),
      type: a.type,
      sourceLabel: a.folder ? `World / ${a.folder.name}` : "World (Root)"
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Prepare a reusable template payload from a loaded source Actor document.
 */
export function prepareSourceTemplate(sourceActor) {
  const sourceObj = sourceActor.toObject();
  return {
    uuid: sourceActor.uuid,
    name: sourceActor.name,
    sourceObj,
    sortedItems: sortItemsParentFirst(foundry.utils.deepClone(sourceObj.items ?? [])),
    clonedEffects: foundry.utils.deepClone(sourceObj.effects ?? [])
  };
}

/**
 * Apply a source Actor template's stats, prototypeToken, parent-first Items, and ActiveEffects
 * onto a target Actor document while respecting keepName / keepArt and actorLink.
 */
export async function applySourceTemplateToActor(
  targetActor,
  template,
  { keepName = true, keepArt = true, tokenDoc = null, actorLinkOverride = null } = {}
) {
  const { sourceObj, sortedItems, clonedEffects } = template;

  const existingItemIds = targetActor.items.map((i) => i.id);
  if (existingItemIds.length) {
    await targetActor.deleteEmbeddedDocuments("Item", existingItemIds);
  }
  const existingEffectIds = targetActor.effects.map((e) => e.id);
  if (existingEffectIds.length) {
    await targetActor.deleteEmbeddedDocuments("ActiveEffect", existingEffectIds);
  }

  const updateData = buildStatMappedActorUpdateData(
    sourceObj,
    {
      isToken: Boolean(targetActor.isToken),
      name: targetActor.name,
      img: targetActor.img,
      tokenName: tokenDoc?.name ?? null,
      tokenTexture: tokenDoc?.texture ?? null,
      prototypeTokenName: targetActor.prototypeToken?.name ?? null,
      prototypeTokenTexture: targetActor.prototypeToken?.texture ?? null,
      actorLink: typeof actorLinkOverride === "boolean" ? actorLinkOverride : targetActor.prototypeToken?.actorLink
    },
    {
      keepName,
      keepArt,
      clone: (v) => foundry.utils.deepClone(v)
    }
  );

  await targetActor.update(updateData, { diff: false, recursive: false });

  if (sortedItems.length) {
    await targetActor.createEmbeddedDocuments("Item", foundry.utils.deepClone(sortedItems), { keepId: true });
  }
  if (clonedEffects.length) {
    await targetActor.createEmbeddedDocuments("ActiveEffect", foundry.utils.deepClone(clonedEffects), { keepId: true });
  }
}
