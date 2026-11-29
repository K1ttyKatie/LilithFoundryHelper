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
 * Read the configured world batch limit (with safe fallback).
 */
export function getBatchLimit() {
  try {
    const val = Number(globalThis.game?.settings?.get(MODULE_ID, SETTINGS.BATCH_LIMIT));
    if (Number.isFinite(val) && val >= 1) return Math.min(500, Math.floor(val));
  } catch {
    // Setting not registered yet or running outside Foundry
  }
  return 100;
}

/**
 * Validate a batch size against the configured limit.
 */
export function checkBatchLimit(count, limit = getBatchLimit()) {
  if (count <= 0) return { ok: false, reason: "empty", limit };
  if (count > limit) return { ok: false, reason: "limit", limit, count };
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
