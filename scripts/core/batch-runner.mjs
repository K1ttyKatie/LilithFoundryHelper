/**
 * Cancellable, bounded-concurrency batch runner with standardized per-row outcome reporting.
 */
import { OUTCOME_STATUS } from "./constants.mjs";

/**
 * Execute a batch of items with bounded concurrency, AbortSignal cancellation, and progress callback.
 * Each worker should return `{ status, detail?, data? }`.
 */
export async function runBatch(items, worker, { concurrency = 5, signal = null, onProgress = null } = {}) {
  const results = new Array(items.length);
  let cursor = 0;
  let completed = 0;
  const total = items.length;

  const runSlot = async () => {
    while (cursor < total) {
      const idx = cursor++;
      const item = items[idx];

      if (signal?.aborted) {
        results[idx] = {
          item,
          status: OUTCOME_STATUS.SKIPPED,
          detail: "Cancelled before processing"
        };
        completed++;
        onProgress?.(completed, total);
        continue;
      }

      try {
        const outcome = await worker(item, idx);
        results[idx] = {
          item,
          status: outcome?.status ?? OUTCOME_STATUS.APPLIED,
          detail: outcome?.detail ?? "",
          data: outcome?.data ?? null
        };
      } catch (err) {
        results[idx] = {
          item,
          status: OUTCOME_STATUS.UNCERTAIN,
          detail: err?.message ?? "Unexpected error"
        };
      }

      completed++;
      onProgress?.(completed, total);
    }
  };

  const slotCount = Math.max(1, Math.min(concurrency, total));
  await Promise.all(Array.from({ length: slotCount }, () => runSlot()));
  return results;
}

/**
 * Summarize an array of batch results by outcome status.
 */
export function summarizeOutcomes(results) {
  const counts = {
    total: results.length,
    applied: 0,
    skipped: 0,
    stale: 0,
    conflict: 0,
    denied: 0,
    failed: 0,
    uncertain: 0
  };
  for (const r of results) {
    const key = String(r.status ?? "").toLowerCase();
    if (key in counts) counts[key]++;
  }
  return counts;
}
