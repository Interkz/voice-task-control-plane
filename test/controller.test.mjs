import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TaskController } from "../src/controller.mjs";
import { JsonTaskStore } from "../src/task-store.mjs";

async function withStore(run) {
  const directory = await mkdtemp(join(tmpdir(), "voice-controller-"));
  try {
    const store = await new JsonTaskStore(join(directory, "tasks.json")).init();
    await run(store);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("approval-required work is not dispatched before approval", async () => {
  await withStore(async (store) => {
    const calls = [];
    const backend = {
      async start(request) {
        calls.push(request);
        return { threadId: "thread_1", turnId: "turn_1" };
      },
    };
    const controller = new TaskController({ store, backend, idFactory: () => "approval" });
    const proposed = await controller.startTask({
      delegationId: "item_approval",
      intent: "Perform an external action.",
      approvalRequired: true,
    });
    assert.equal(proposed.operation.status, "awaiting_approval");
    assert.equal(calls.length, 0);

    const approved = await controller.approveTask(proposed.operation.id);
    assert.equal(approved.status, "running");
    assert.equal(calls.length, 1);
  });
});

test("an uncertain dispatch fails closed and is not retried as a duplicate", async () => {
  await withStore(async (store) => {
    let calls = 0;
    const backend = {
      async start() {
        calls += 1;
        throw new Error("connection closed before receipt");
      },
    };
    const controller = new TaskController({ store, backend, idFactory: () => "uncertain" });
    const first = await controller.startTask({ delegationId: "item_uncertain", intent: "Run tests." });
    assert.equal(first.operation.status, "blocked");
    assert.equal(first.operation.evidence.kind, "uncertain_backend_receipt");

    const repeated = await controller.startTask({ delegationId: "item_uncertain", intent: "Run tests." });
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.operation.status, "blocked");
    assert.equal(calls, 1);
  });
});
