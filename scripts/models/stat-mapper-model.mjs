/**
 * Pure domain model for PF2e Unified Stat Mapper.
 */

const ITEM_CREATION_PRIORITY = {
  spellcastingEntry: 0,
  backpack: 1
};

/**
 * Sort embedded items parent-first so spellcastingEntry and backpack IDs exist before child spells/items.
 */
export function sortItemsParentFirst(items) {
  return [...(items ?? [])].sort((a, b) => {
    const pa = ITEM_CREATION_PRIORITY[a?.type] ?? 2;
    const pb = ITEM_CREATION_PRIORITY[b?.type] ?? 2;
    return pa - pb;
  });
}

/**
 * Plan Stat Mapper target rows for Selected Tokens mode with linked-actor deduplication & self-mapping guards.
 */
export function planTokenStatMapTargets(tokens, sourceActor, { updateBaseActor = true, keepName = true, keepArt = true } = {}) {
  const seenBaseIds = new Set();
  const rows = [];

  for (const token of tokens) {
    const actor = token.actor;
    if (!actor) {
      rows.push({
        key: `token:${token.id}`,
        kind: "token",
        tokenId: token.id,
        actorId: token.actorId ?? null,
        name: token.name,
        img: token.img || "icons/svg/mystery-man.svg",
        actorType: "missing",
        linked: Boolean(token.actorLink),
        included: false,
        disabled: true,
        warning: "Broken actor link — use Broken Token Rescue first"
      });
      continue;
    }

    const isSelf = sourceActor && (actor.id === sourceActor.id || token.actorId === sourceActor.id);
    const typeChanges = sourceActor && actor.type !== sourceActor.type;

    if (updateBaseActor && token.baseActorId && !isSelf) {
      if (!seenBaseIds.has(token.baseActorId)) {
        seenBaseIds.add(token.baseActorId);
        rows.push({
          key: `base:${token.baseActorId}`,
          kind: "baseActor",
          tokenId: token.id,
          actorId: token.baseActorId,
          name: token.baseActorName || token.name,
          img: token.baseActorImg || token.img || "icons/svg/mystery-man.svg",
          actorType: actor.type,
          linked: true,
          included: true,
          disabled: false,
          willUnlink: false,
          typeChanges,
          newNamePreview: keepName ? (token.baseActorName || token.name) : (sourceActor?.name ?? ""),
          keepArt,
          warning: typeChanges ? `Actor type changes (${actor.type} -> ${sourceActor.type})` : ""
        });
      }
      if (!token.actorLink) {
        rows.push({
          key: `synthetic:${token.id}`,
          kind: "syntheticToken",
          tokenId: token.id,
          actorId: token.actorId,
          name: `${token.name} (Unlinked Canvas Token)`,
          img: token.img || "icons/svg/mystery-man.svg",
          actorType: actor.type,
          linked: false,
          included: true,
          disabled: false,
          willUnlink: false,
          typeChanges,
          newNamePreview: keepName ? token.name : (sourceActor?.name ?? ""),
          keepArt,
          warning: typeChanges ? `Actor type changes (${actor.type} -> ${sourceActor.type})` : ""
        });
      }
    } else {
      rows.push({
        key: `token:${token.id}`,
        kind: "tokenOnly",
        tokenId: token.id,
        actorId: token.actorId,
        name: token.name,
        img: token.img || "icons/svg/mystery-man.svg",
        actorType: actor.type,
        linked: Boolean(token.actorLink),
        included: !isSelf,
        disabled: Boolean(isSelf),
        willUnlink: Boolean(token.actorLink && !updateBaseActor),
        typeChanges,
        newNamePreview: keepName ? token.name : (sourceActor?.name ?? ""),
        keepArt,
        warning: isSelf
          ? "Cannot map actor onto itself"
          : token.actorLink && !updateBaseActor
            ? "Token will be unlinked so base actor stays untouched"
            : typeChanges
              ? `Actor type changes (${actor.type} -> ${sourceActor.type})`
              : ""
      });
    }
  }

  return rows;
}

/**
 * Plan Stat Mapper target rows for Actor Folder mode.
 */
export function planFolderStatMapTargets(actors, sourceActor, { keepName = true, keepArt = true } = {}) {
  return actors.map((actor) => {
    const isSelf = Boolean(sourceActor && actor.id === sourceActor.id);
    const typeChanges = Boolean(sourceActor && actor.type !== sourceActor.type);
    return {
      key: `actor:${actor.id}`,
      kind: "worldActor",
      tokenId: null,
      actorId: actor.id,
      name: actor.name,
      img: actor.img || "icons/svg/mystery-man.svg",
      actorType: actor.type,
      linked: true,
      included: !isSelf,
      disabled: isSelf,
      willUnlink: false,
      typeChanges,
      newNamePreview: keepName ? actor.name : (sourceActor?.name ?? ""),
      keepArt,
      warning: isSelf
        ? "Source actor (excluded automatically)"
        : typeChanges
          ? `Actor type changes (${actor.type} -> ${sourceActor.type})`
          : ""
    };
  });
}

/**
 * Extract a concise stat summary for a source actor preview card.
 */
export function buildSourceStatSummary(sourceActor) {
  if (!sourceActor) return null;
  const sys = sourceActor.system ?? {};
  return {
    uuid: sourceActor.uuid,
    name: sourceActor.name,
    img: sourceActor.img || "icons/svg/mystery-man.svg",
    type: sourceActor.type,
    level: Number(sys.details?.level?.value ?? 0),
    hp: Number(sys.attributes?.hp?.max ?? 0),
    ac: Number(sys.attributes?.ac?.value ?? 0),
    fort: Number(sys.saves?.fortitude?.value ?? 0),
    ref: Number(sys.saves?.reflex?.value ?? 0),
    will: Number(sys.saves?.will?.value ?? 0),
    itemCount: Array.isArray(sourceActor.items) ? sourceActor.items.length : (sourceActor.items?.size ?? 0),
    effectCount: Array.isArray(sourceActor.effects) ? sourceActor.effects.length : (sourceActor.effects?.size ?? 0)
  };
}

/**
 * Filter and sort a Compendium NPC or World Actor source pool for picker UIs.
 */
export function filterAndSortSourcePool(
  pool,
  { searchQuery = "", levelFilter = "all", sortMode = "name-asc", selectedUuid = "", limit = 120 } = {}
) {
  const safePool = Array.isArray(pool) ? pool : [];
  const uniqueLevels = [...new Set(safePool.map((e) => e.level))].sort((a, b) => a - b);
  const q = String(searchQuery ?? "").trim().toLowerCase();

  const filtered = safePool.filter((e) => {
    if (q && !String(e.name ?? "").toLowerCase().includes(q)) return false;
    if (levelFilter !== "all" && e.level !== Number(levelFilter)) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (sortMode === "name-desc") return b.name.localeCompare(a.name);
    if (sortMode === "level-asc") return a.level - b.level || a.name.localeCompare(b.name);
    if (sortMode === "level-desc") return b.level - a.level || a.name.localeCompare(b.name);
    return a.name.localeCompare(b.name);
  });

  const displayPool = filtered.slice(0, limit).map((e) => ({
    ...e,
    selected: Boolean(selectedUuid) && e.uuid === selectedUuid
  }));

  const levels = uniqueLevels.map((l) => ({
    value: String(l),
    label: `Level ${l}`,
    selected: String(l) === String(levelFilter)
  }));

  return {
    displayPool,
    filteredCount: filtered.length,
    levels
  };
}

/**
 * Construct the pure Actor update payload for stat-mapping a source actor onto a target actor.
 */
export function buildStatMappedActorUpdateData(
  sourceObj,
  targetMeta,
  { keepName = true, keepArt = true, clone = (v) => structuredClone(v) } = {}
) {
  const preservedName = keepName ? (targetMeta.tokenName ?? targetMeta.name) : sourceObj.name;
  const preservedImg = keepArt ? targetMeta.img : sourceObj.img;
  const preservedTokenName = keepName
    ? (targetMeta.tokenName ?? targetMeta.prototypeTokenName ?? targetMeta.name)
    : (sourceObj.prototypeToken?.name || sourceObj.name);
  const preservedTokenTexture = keepArt
    ? clone(targetMeta.tokenTexture ?? targetMeta.prototypeTokenTexture ?? null)
    : clone(sourceObj.prototypeToken?.texture ?? null);

  const updateData = {
    type: sourceObj.type,
    name: preservedName,
    img: preservedImg,
    system: clone(sourceObj.system)
  };

  if (!targetMeta.isToken && sourceObj.prototypeToken) {
    const clonedProto = clone(sourceObj.prototypeToken);
    clonedProto.name = preservedTokenName;
    if (preservedTokenTexture) {
      clonedProto.texture = { ...(clonedProto.texture ?? {}), ...preservedTokenTexture };
    }
    if (typeof targetMeta.actorLink === "boolean") {
      clonedProto.actorLink = targetMeta.actorLink;
    }
    updateData.prototypeToken = clonedProto;
  }

  return updateData;
}
