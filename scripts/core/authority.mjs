/**
 * Authority, scene readiness, and batch-limit guard rails.
 */
import { MODULE_ID, SETTINGS } from "./constants.mjs";

/**
 * Determine whether the current user is authorized to use the GM Workbench.
 * Full GM (role >= GAMEMASTER) is always allowed; Assistant GM is allowed only when enabled in world settings.
 */
export function isAuthorizedGM(user = globalThis.game?.user) {
  if (!user) return false;
  const roles = globalThis.CONST?.USER_ROLES;
  const gmRole = roles?.GAMEMASTER ?? 4;
  const assistantRole = roles?.ASSISTANT ?? 3;

  if (user.role >= gmRole) return true;
  if (user.isGM && user.role >= assistantRole) {
    try {
      return Boolean(globalThis.game?.settings?.get(MODULE_ID, SETTINGS.ALLOW_ASSISTANT_GM));
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Verify that the canvas is ready and an active scene is loaded.
 */
export function getReadyScene() {
  if (!globalThis.canvas?.ready || !globalThis.canvas?.scene) return null;
  return globalThis.canvas.scene;
}

/**
 * Read the configured world batch limit.
 * Returns Infinity (unlimited) — arbitrary batch limits are no longer imposed.
 */
export function getBatchLimit() {
  return Infinity;
}

/**
 * Validate a batch size. Rejects empty batches (<= 0) and only enforces an upper
 * bound when a finite positive limit is explicitly supplied.
 */
export function checkBatchLimit(count, limit = getBatchLimit()) {
  if (count <= 0) return { ok: false, reason: "empty", limit };
  if (Number.isFinite(limit) && limit > 0 && count > limit) {
    return { ok: false, reason: "limit", limit, count };
  }
  return { ok: true, limit, count };
}

/**
 * Verify a document can be modified by the current user for a given action.
 */
export function canModifyDocument(doc, action = "update", user = globalThis.game?.user) {
  if (!doc || !user) return false;
  if (typeof doc.canUserModify === "function") {
    return Boolean(doc.canUserModify(user, action));
  }
  return isAuthorizedGM(user);
}
