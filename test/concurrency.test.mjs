import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TaskController } from "../src/controller.mjs";
import { JsonTaskStore, VersionConflictError } from "../src/task-store.mjs";

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "voice-concurrency-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A backend whose calls stay pending until the test releases them. */
function gatedBackend() {
  const calls = { start: 0, cancel: 0, steer: 0 };
  const gates = [];
  const wait = () => new Promise((resolve) => gates.push(resolve));
  return {
    calls,
    release: () => gates.splice(0).forEach((resolve) => resolve()),
    async start() {
      calls.start += 1;
      await wait();
      return { threadId: "thread_1", turnId: "turn_1" };
    },
    async cancel() {
      calls.cancel += 1;
      return { interrupted: true };
    },
    async steer() {
      calls.steer += 1;
      await wait();
      return { accepted: true };
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(condition, label) {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
const limit = { timeout: 5000 };
let ids = 0;
const idFactory = () => `t${(ids += 1)}`;

test("concurrent starts for one delegation dispatch exactly once", limit, async () => {
  await withDirectory(async (directory) => {
    const store = await new JsonTaskStore(join(directory, "tasks.json")).init();
    const backend = gatedBackend();
    const controller = new TaskController({ store, backend, idFactory });

    const racing = Array.from({ length: 5 }, () =>
      controller.startTask({ delegationId: "item_race", intent: "Run the tests." }),
    );
    await until(() => backend.calls.start === 1, 'start');
    backend.release();
    const results = await Promise.all(racing);

    assert.equal(backend.calls.start, 1);
    assert.equal(results.filter((r) => !r.duplicate).length, 1);
    assert.equal((await store.list()).length, 1);
  });
});

test("a cancel during dispatch wins over the late start receipt", limit, async () => {
  await withDirectory(async (directory) => {
    const store = await new JsonTaskStore(join(directory, "tasks.json")).init();
    const backend = gatedBackend();
    const controller = new TaskController({ store, backend, idFactory });

    const starting = controller.startTask({ delegationId: "item_cancel_early", intent: "Refactor module." });
    await until(() => backend.calls.start === 1, 'start');
    const [operation] = await store.list();
    assert.equal(operation.status, "dispatching");

    const cancel = await controller.cancelTask(operation.id);
    assert.equal(cancel.operation.status, "cancel_requested");

    backend.release();
    const { operation: final } = await starting;
    assert.equal(final.status, "cancelled");
    assert.equal(backend.calls.cancel, 1, "the started turn is interrupted once it exists");
  });
});

test("a cancel while steering is not overwritten by the steer receipt", limit, async () => {
  await withDirectory(async (directory) => {
    const store = await new JsonTaskStore(join(directory, "tasks.json")).init();
    const backend = gatedBackend();
    const controller = new TaskController({ store, backend, idFactory });

    const starting = controller.startTask({ delegationId: "item_steer_cancel", intent: "Draft the API." });
    await until(() => backend.calls.start === 1, 'start');
    backend.release();
    const { operation } = await starting;

    const steering = controller.steerTask(operation.id, { intent: "Use REST.", expectedRevision: 1 });
    await until(() => backend.calls.steer === 1, 'steer');
    await controller.cancelTask(operation.id);
    backend.release();
    await steering;

    assert.equal((await store.get(operation.id)).status, "cancelled");
  });
});

test("concurrent approvals dispatch once", limit, async () => {
  await withDirectory(async (directory) => {
    const store = await new JsonTaskStore(join(directory, "tasks.json")).init();
    const backend = gatedBackend();
    const controller = new TaskController({ store, backend, idFactory });
    const { operation } = await controller.startTask({
      delegationId: "item_double_approve",
      intent: "Send the report.",
      approvalRequired: true,
    });

    const approvals = [controller.approveTask(operation.id), controller.approveTask(operation.id)];
    await until(() => backend.calls.start === 1, 'start');
    backend.release();
    await Promise.all(approvals);

    assert.equal(backend.calls.start, 1);
    assert.equal((await store.get(operation.id)).status, "running");
  });
});

test("after a crash mid-dispatch, restart blocks the task instead of re-sending it", limit, async () => {
  await withDirectory(async (directory) => {
    const file = join(directory, "tasks.json");
    const crashed = gatedBackend();
    const before = new TaskController({ store: await new JsonTaskStore(file).init(), backend: crashed, idFactory });
    before.startTask({ delegationId: "item_crash", intent: "Migrate the schema." }); // never resolves: the process "dies"
    await until(() => crashed.calls.start === 1, 'start');

    const backend = gatedBackend();
    const store = await new JsonTaskStore(file).init(); // fresh process reads the persisted file
    const after = new TaskController({ store, backend, idFactory });
    const [blocked] = await after.reconcileAfterRestart();
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.evidence.kind, "uncertain_backend_receipt");

    const retry = await after.startTask({ delegationId: "item_crash", intent: "Migrate the schema." });
    assert.equal(retry.duplicate, true);
    assert.equal(backend.calls.start, 0);
  });
});

test("concurrent deliveries reach the sink once", limit, async () => {
  await withDirectory(async (directory) => {
    const store = await new JsonTaskStore(join(directory, "tasks.json")).init();
    let delivered = 0;
    const delivery = {
      async deliver() {
        delivered += 1;
        await tick();
        return { confirmed: true, receiptId: "r1" };
      },
    };
    const backend = { async start() { return { threadId: "t", turnId: "u" }; } };
    const controller = new TaskController({ store, backend, delivery, idFactory });
    const { operation } = await controller.startTask({ delegationId: "item_deliver", intent: "Summarise." });
    await controller.completeTask(operation.id, { revision: 1, result: { summary: "ok" }, evidence: { kind: "test" } });

    await Promise.all([controller.deliverResult(operation.id), controller.deliverResult(operation.id)]);
    assert.equal(delivered, 1);
    assert.equal((await store.get(operation.id)).deliveryState, "delivered");
  });
});

test("the store rejects a write based on a stale read", limit, async () => {
  await withDirectory(async (directory) => {
    const store = await new JsonTaskStore(join(directory, "tasks.json")).init();
    const created = await store.create({ id: "op_1", delegationId: "d1", status: "authorized" });
    const first = await store.get("op_1");
    const second = await store.get("op_1");
    await store.update({ ...first, status: "running" });
    await assert.rejects(store.update({ ...second, status: "cancelled" }), VersionConflictError);
    assert.equal((await store.get("op_1")).status, "running");
    assert.equal(created.version, 1);
  });
});

test("one failed disk write does not block later writes", limit, async () => {
  await withDirectory(async (directory) => {
    const folder = join(directory, "state");
    const store = await new JsonTaskStore(join(folder, "tasks.json")).init();
    await store.create({ id: "op_1", delegationId: "d1", status: "authorized" });
    await rm(folder, { recursive: true, force: true });
    await assert.rejects(store.update({ ...(await store.get("op_1")), status: "running" }));
    await mkdir(folder);
    const saved = await store.update({ ...(await store.get("op_1")), status: "completed" });
    assert.equal(saved.status, "completed");
  });
});
