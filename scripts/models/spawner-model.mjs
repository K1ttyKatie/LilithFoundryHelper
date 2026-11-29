/**
 * Pure domain model for Random Token Spawner with Lock/Pin, Swap, and 2D SVG Mini-Map preview.
 */
import { shuffleArray } from "./folder-utils.mjs";

/**
 * Generate or regenerate a token spawn plan, preserving locked slots.
 */
export function buildSpawnerPlan(actorPool, config, previousSlots = [], rng = Math.random) {
  const pool = actorPool ?? [];
  if (pool.length === 0) return { slots: [], warning: "empty-pool" };

  const requested = Math.max(1, Math.floor(Number(config.amount) || 1));
  const allowDuplicates = Boolean(config.allowDuplicates);
  const targetCount = allowDuplicates ? requested : Math.min(requested, pool.length);
  const warning = !allowDuplicates && requested > pool.length ? "capped-to-pool" : "";

  const poolById = new Map(pool.map((a) => [a.id, a]));
  const slots = new Array(targetCount).fill(null);
  const usedIds = new Set();

  // Preserve locked slots that still exist in pool
  for (let i = 0; i < targetCount; i++) {
    const prev = previousSlots[i];
    if (prev?.locked && poolById.has(prev.actorId)) {
      const actor = poolById.get(prev.actorId);
      slots[i] = {
        slotIndex: i,
        actorId: actor.id,
        name: actor.name,
        img: actor.img || "icons/svg/mystery-man.svg",
        locked: true
      };
      if (!allowDuplicates) usedIds.add(actor.id);
    }
  }

  // Fill unlocked slots
  if (allowDuplicates) {
    for (let i = 0; i < targetCount; i++) {
      if (slots[i]) continue;
      const pick = pool[Math.floor(rng() * pool.length)];
      slots[i] = {
        slotIndex: i,
        actorId: pick.id,
        name: pick.name,
        img: pick.img || "icons/svg/mystery-man.svg",
        locked: false
      };
    }
  } else {
    const remaining = shuffleArray(pool.filter((a) => !usedIds.has(a.id)), rng);
    let rIdx = 0;
    for (let i = 0; i < targetCount; i++) {
      if (slots[i]) continue;
      const pick = remaining[rIdx++];
      if (!pick) break;
      slots[i] = {
        slotIndex: i,
        actorId: pick.id,
        name: pick.name,
        img: pick.img || "icons/svg/mystery-man.svg",
        locked: false
      };
    }
  }

  return { slots: slots.filter(Boolean), warning };
}

/**
 * Swap a single slot to a chosen actor from the pool.
 */
export function swapSpawnerSlot(slots, slotIndex, newActor) {
  if (!newActor) return slots;
  return slots.map((s) =>
    s.slotIndex === slotIndex
      ? {
          ...s,
          actorId: newActor.id,
          name: newActor.name,
          img: newActor.img || "icons/svg/mystery-man.svg"
        }
      : s
  );
}

/**
 * Compute world placement coordinates and normalized 2D SVG mini-map preview coordinates.
 * pattern: "grid" | "row" | "scatter"
 */
export function computeSpawnerLayout(slots, { anchorX, anchorY, gridSize = 100, pattern = "grid", spacingMultiplier = 1 }, rng = Math.random) {
  const count = slots.length;
  if (count === 0) return { placements: [], svgTokens: [], viewBox: "0 0 240 140" };

  const step = Math.max(10, Math.round(gridSize * Math.max(0.5, Number(spacingMultiplier) || 1)));
  const placements = [];

  if (pattern === "row") {
    const startX = anchorX - ((count - 1) * step) / 2;
    for (let i = 0; i < count; i++) {
      placements.push({ ...slots[i], x: startX + i * step, y: anchorY });
    }
  } else if (pattern === "scatter") {
    const radius = Math.max(step, Math.ceil(Math.sqrt(count)) * step);
    const occupied = new Set();
    for (let i = 0; i < count; i++) {
      let x = anchorX;
      let y = anchorY;
      for (let attempt = 0; attempt < 25; attempt++) {
        const angle = rng() * Math.PI * 2;
        const dist = Math.sqrt(rng()) * radius;
        const gx = Math.round((anchorX + Math.cos(angle) * dist) / step) * step;
        const gy = Math.round((anchorY + Math.sin(angle) * dist) / step) * step;
        const key = `${gx}:${gy}`;
        if (!occupied.has(key) || attempt === 24) {
          occupied.add(key);
          x = gx;
          y = gy;
          break;
        }
      }
      placements.push({ ...slots[i], x, y });
    }
  } else {
    // Centered rectangular grid
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    const startX = anchorX - ((cols - 1) * step) / 2;
    const startY = anchorY - ((rows - 1) * step) / 2;
    for (let i = 0; i < count; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      placements.push({
        ...slots[i],
        x: startX + col * step,
        y: startY + row * step
      });
    }
  }

  // Normalize into 240x140 SVG mini-map
  const xs = placements.map((p) => p.x);
  const ys = placements.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = Math.max(step, maxX - minX);
  const spanY = Math.max(step, maxY - minY);

  const svgTokens = placements.map((p, idx) => ({
    slotIndex: p.slotIndex,
    label: String(idx + 1),
    name: p.name,
    locked: Boolean(p.locked),
    cx: maxX === minX ? 120 : Math.round(30 + ((p.x - minX) / spanX) * 180),
    cy: maxY === minY ? 70 : Math.round(25 + ((p.y - minY) / spanY) * 90)
  }));

  return { placements, svgTokens, viewBox: "0 0 240 140" };
}
