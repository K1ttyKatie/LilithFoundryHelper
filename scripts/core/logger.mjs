/**
 * Namespaced operational logger for Lilith Helper Module.
 * Records operation IDs, stage, counts, and reason codes without leaking private document contents.
 */
import { MODULE_ID } from "./constants.mjs";

const PREFIX = "LilithHelper |";

export function makeRunId(toolId) {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  return `${toolId}-${stamp}-${rand}`;
}

export const logger = {
  info(message, meta = null) {
    if (meta) console.info(PREFIX, message, meta);
    else console.info(PREFIX, message);
  },
  warn(message, meta = null) {
    if (meta) console.warn(PREFIX, message, meta);
    else console.warn(PREFIX, message);
  },
  error(message, error = null, meta = null) {
    if (error && meta) console.error(PREFIX, message, meta, error);
    else if (error) console.error(PREFIX, message, error);
    else console.error(PREFIX, message);
  },
  moduleId: MODULE_ID
};
