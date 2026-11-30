import test from "node:test";
import assert from "node:assert/strict";
import { checkBatchLimit, getBatchLimit } from "../scripts/core/authority.mjs";
import { runBatch, summarizeOutcomes } from "../scripts/core/batch-runner.mjs";
import { OUTCOME_STATUS } from "../scripts/core/constants.mjs";
import { createFoundryRollbackAdapter, RollbackStore } from "../scripts/core/rollback.mjs";

test("checkBatchLimit allows unlimited batches by default and enforces explicit bounds", () => {
  assert.equal(getBatchLimit(), Infinity);
  assert.equal(checkBatchLimit(0).ok, false);
  assert.equal(checkBatchLimit(0).reason, "empty");
  assert.equal(checkBatchLimit(1000).ok, true);
  assert.equal(checkBatchLimit(0, 50).ok, false);
  assert.equal(checkBatchLimit(51, 50).ok, false);
  assert.equal(checkBatchLimit(25, 50).ok, true);
});

test("runBatch handles mixed outcomes, errors, and AbortSignal cancellation", async () => {
  const ac = new AbortController();
  const items = ["ok", "stale", "boom", "after-cancel"];
  const results = await runBatch(
    items,
    async (item) => {
      if (item === "ok") return { status: OUTCOME_STATUS.APPLIED, detail: "done" };
      if (item === "stale") return { status: OUTCOME_STATUS.STALE, detail: "changed" };
      if (item === "boom") {
        ac.abort();
        throw new Error("network blip");
      }
      return { status: OUTCOME_STATUS.APPLIED };
    },
    { concurrency: 1, signal: ac.signal }
  );

  const summary = summarizeOutcomes(results);
  assert.equal(summary.applied, 1);
  assert.equal(summary.stale, 1);
  assert.equal(summary.uncertain, 1);
  assert.equal(summary.skipped, 1);
});

test("RollbackStore enforces history cap and executes undo in reverse order", async () => {
  const store = new RollbackStore(2);
  store.record({ runId: "r1", toolId: "shop", toolTitle: "Shop", summary: "Run 1", operations: [{ kind: "op1" }] });
  store.record({
    runId: "r2",
    toolId: "scaler",
    toolTitle: "Scaler",
    summary: "Run 2",
    operations: [{ kind: "first" }, { kind: "second" }]
  });
  store.record({ runId: "r3", toolId: "sorter", toolTitle: "Sorter", summary: "Run 3", operations: [{ kind: "op3" }] });

  assert.equal(store.list().length, 2);
  assert.equal(store.get("r1"), null);

  const executed = [];
  const entry = await store.undo("r2", {
    async execute(op) {
      executed.push(op.kind);
      return { status: OUTCOME_STATUS.APPLIED, detail: "reverted" };
    }
  });

  assert.deepEqual(executed, ["second", "first"]);
  assert.equal(entry.status, "rolled-back");
  await assert.rejects(() => store.undo("r2"));
});

test("createFoundryRollbackAdapter handles deleteItems for created World Items", async () => {
  const prevGame = globalThis.game;
  const prevItem = globalThis.Item;
  const deletedBatches = [];

  globalThis.game = {
    items: new Map([["item-1", { id: "item-1" }]])
  };
  globalThis.Item = {
    async deleteDocuments(ids) {
      deletedBatches.push(ids);
    }
  };

  try {
    const adapter = createFoundryRollbackAdapter();
    const res = await adapter.execute({ kind: "deleteItems", ids: ["item-1", "item-missing"] });
    assert.equal(res.status, OUTCOME_STATUS.APPLIED);
    assert.deepEqual(deletedBatches, [["item-1"]]);

    const skip = await adapter.execute({ kind: "deleteItems", ids: ["item-missing"] });
    assert.equal(skip.status, OUTCOME_STATUS.SKIPPED);
  } finally {
    globalThis.game = prevGame;
    globalThis.Item = prevItem;
  }
});
