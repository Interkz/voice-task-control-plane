import { randomUUID } from "node:crypto";
import { classifyControlIntent } from "./intent.mjs";
import { DuplicateDelegationError, VersionConflictError } from "./task-store.mjs";

const TERMINAL = new Set(["completed", "cancelled", "failed", "blocked"]);
const UNCERTAIN = new Set(["dispatching", "steering", "cancel_requested"]);
const NO_CHANGE = Symbol("no change");
const MAX_CONFLICT_RETRIES = 5;

function event(type, at, details = {}) {
  return { type, at, ...details };
}

export class StaleRevisionError extends Error {
  constructor(expected, actual) {
    super(`Stale revision: expected ${expected}, current ${actual}.`);
  }
}

/**
 * Owns the lifecycle of delegated tasks.
 *
 * Every state change goes through `#mutate`, a read-modify-write loop over the
 * store's compare-and-set `update`. Backend calls happen between two such
 * transitions: the intent is persisted first ("dispatching", "steering",
 * "cancel_requested"), then the side effect runs, then the receipt is applied
 * to whatever the operation looks like *now*, not to a stale copy.
 */
export class TaskController {
  #store;
  #backend;
  #delivery;
  #live;
  #clock;
  #idFactory;

  constructor({ store, backend, delivery, live = null, clock = () => new Date().toISOString(), idFactory = randomUUID }) {
    if (!store || !backend) throw new Error("store and backend are required.");
    this.#store = store;
    this.#backend = backend;
    this.#delivery = delivery;
    this.#live = live;
    this.#clock = clock;
    this.#idFactory = idFactory;
  }

  async startTask({ delegationId, intent, cwd, approvalRequired = false, approved = false }) {
    if (!delegationId) throw new Error("delegationId is required for exactly-once dispatch.");
    if (!intent?.trim()) throw new Error("intent is required.");

    const existing = await this.#store.findByDelegationId(delegationId);
    if (existing) return { operation: existing, duplicate: true };

    const now = this.#clock();
    const gated = approvalRequired && !approved;
    let operation;
    try {
      operation = await this.#store.create({
        id: `op_${this.#idFactory()}`,
        delegationId,
        intent: intent.trim(),
        cwd: cwd ?? null,
        revision: 1,
        status: gated ? "awaiting_approval" : "authorized",
        deliveryState: "not_ready",
        backend: null,
        result: null,
        evidence: null,
        pendingCommand: null,
        createdAt: now,
        updatedAt: now,
        history: [event("created", now, { revision: 1 }), event(gated ? "approval_required" : "authorized", now)],
      });
    } catch (error) {
      // Lost a race with a concurrent start for the same delegation: the
      // winner dispatches, this caller reports the duplicate.
      if (!(error instanceof DuplicateDelegationError)) throw error;
      return { operation: await this.#store.findByDelegationId(delegationId), duplicate: true };
    }

    if (gated) return { operation, duplicate: false };
    return { operation: await this.#dispatch(operation.id), duplicate: false };
  }

  async approveTask(operationId) {
    let approvedNow = false;
    const operation = await this.#mutate(operationId, (op, now) => {
      approvedNow = false;
      if (op.status !== "awaiting_approval") return NO_CHANGE;
      op.status = "authorized";
      op.history.push(event("authorized", now));
      approvedNow = true;
    });
    return approvedNow ? this.#dispatch(operationId) : operation;
  }

  async steerTask(operationId, { intent, expectedRevision }) {
    if (!intent?.trim()) throw new Error("intent is required.");
    let revision;
    const operation = await this.#mutate(operationId, (op, now) => {
      if (op.status !== "running") throw new Error(`Cannot steer operation in ${op.status} state.`);
      if (op.revision !== expectedRevision) throw new StaleRevisionError(expectedRevision, op.revision);
      revision = op.revision + 1;
      op.intent = intent.trim();
      op.revision = revision;
      op.status = "steering";
      op.pendingCommand = { id: `${op.id}:steer:${revision}`, type: "steer", status: "pending", requestedAt: now };
      op.history.push(event("steer_requested", now, { revision, commandId: op.pendingCommand.id }));
    });

    let backendReceipt;
    try {
      backendReceipt = await this.#backend.steer({
        operationId,
        threadId: operation.backend.threadId,
        turnId: operation.backend.turnId,
        intent: intent.trim(),
        revision,
      });
    } catch (error) {
      return this.#blockUncertain(operationId, "steer", error);
    }
    return this.#mutate(operationId, (op, now) => {
      op.history.push(event("steered", now, { revision, backendReceipt }));
      // A cancel may have been requested while the steer was in flight; it wins.
      if (op.status === "steering") {
        op.status = "running";
        op.pendingCommand = null;
      }
    });
  }

  async cancelTask(operationId, { expectedRevision } = {}) {
    let outcome;
    const operation = await this.#mutate(operationId, (op, now) => {
      outcome = null;
      if (TERMINAL.has(op.status) || op.status === "cancel_requested") {
        outcome = "duplicate";
        return NO_CHANGE;
      }
      if (expectedRevision !== undefined && op.revision !== expectedRevision) {
        throw new StaleRevisionError(expectedRevision, op.revision);
      }
      outcome = {
        dispatching: "after_start", // no turn exists yet; #dispatch cancels once it has one
        running: "backend",
        steering: "backend",
      }[op.status] ?? "local"; // awaiting_approval / authorized: nothing was sent
      op.status = "cancel_requested";
      op.pendingCommand = { id: `${op.id}:cancel:${op.revision}`, type: "cancel", status: "pending", requestedAt: now };
      op.history.push(event("cancel_requested", now, { commandId: op.pendingCommand.id }));
    });

    if (outcome === "duplicate") return { operation, duplicate: true };
    if (outcome === "after_start") return { operation, duplicate: false };
    if (outcome === "local") return { operation: await this.#markCancelled(operationId, null), duplicate: false };
    return { operation: await this.#sendCancel(operationId), duplicate: false };
  }

  async completeTask(operationId, { revision, result, evidence }) {
    if (!evidence) throw new Error("Completion evidence is required.");
    let reason = null;
    const operation = await this.#mutate(operationId, (op, now) => {
      reason = null;
      if (op.revision !== revision) reason = "stale_revision";
      else if (op.status !== "running") reason = op.status === "cancelled" ? "cancelled" : `state_${op.status}`;
      if (reason) return NO_CHANGE;
      op.status = "completed";
      op.deliveryState = "pending";
      op.result = result;
      op.evidence = evidence;
      op.history.push(event("completed", now, { revision, evidence }));
    });
    return reason ? { operation, accepted: false, reason } : { operation, accepted: true };
  }

  async deliverResult(operationId) {
    if (!this.#delivery) throw new Error("No delivery adapter is configured.");
    let claimed = false;
    let operation = await this.#mutate(operationId, (op, now) => {
      claimed = false;
      if (!TERMINAL.has(op.status)) throw new Error(`Operation ${operationId} has no terminal result to deliver.`);
      if (op.deliveryState === "delivered" || op.deliveryState === "delivering") return NO_CHANGE;
      op.deliveryState = "delivering";
      op.history.push(event("delivery_started", now));
      claimed = true;
    });
    if (!claimed) return { operation, duplicate: true };

    let receipt;
    try {
      receipt = await this.#delivery.deliver(operation);
    } catch (error) {
      await this.#mutate(operationId, (op, now) => {
        op.deliveryState = "pending";
        op.history.push(event("delivery_failed", now, { error: error?.message ?? String(error) }));
      });
      throw error;
    }
    operation = await this.#mutate(operationId, (op, now) => {
      op.history.push(event("delivery_attempted", now, { receipt }));
      if (receipt.confirmed) {
        op.deliveryState = "delivered";
        op.deliveryReceipt = receipt;
        op.history.push(event("delivered", now, { receiptId: receipt.receiptId }));
      } else {
        op.deliveryState = "pending";
      }
    });
    return { operation, duplicate: false, receipt };
  }

  async deliverPending() {
    const pending = (await this.#store.list()).filter(
      (operation) => TERMINAL.has(operation.status) && operation.deliveryState === "pending",
    );
    const results = [];
    for (const operation of pending) {
      results.push(await this.deliverResult(operation.id));
    }
    return results;
  }

  /**
   * Run once at startup. A command that was in flight when the process died
   * may or may not have reached the backend, so retrying could duplicate
   * work: it is blocked and surfaced instead. A delivery that was in flight
   * returns to "pending" (delivery is at-least-once; sinks dedupe on the
   * operation id).
   */
  async reconcileAfterRestart() {
    const operations = await this.#store.list();
    const reconciled = [];
    for (const operation of operations) {
      if (UNCERTAIN.has(operation.status)) {
        reconciled.push(
          await this.#blockUncertain(
            operation.id,
            operation.pendingCommand?.type ?? "unknown",
            new Error("Process restarted before receipt."),
          ),
        );
      } else if (operation.deliveryState === "delivering") {
        reconciled.push(
          await this.#mutate(operation.id, (op, now) => {
            op.deliveryState = "pending";
            op.history.push(event("delivery_reset_after_restart", now));
          }),
        );
      }
    }
    return reconciled;
  }

  async handleUtterance({ text, activeOperationId }) {
    const control = classifyControlIntent(text);
    const active = activeOperationId ? await this.#store.get(activeOperationId) : null;
    if (control.kind === "stop_speaking") {
      await this.#live?.stopSpeaking?.();
      return { control, operation: active };
    }
    if (!active || control.kind === "conversation" || control.kind === "status") {
      return { control, operation: active };
    }
    if (control.kind === "cancel_task") {
      await this.#live?.stopSpeaking?.();
      const result = await this.cancelTask(active.id, { expectedRevision: active.revision });
      return { control, operation: result.operation };
    }
    if (control.kind === "steer_task") {
      const operation = await this.steerTask(active.id, { intent: control.text, expectedRevision: active.revision });
      return { control, operation };
    }
    return { control, operation: active };
  }

  async get(operationId) {
    return this.#store.get(operationId);
  }

  async #dispatch(operationId) {
    let claimed = false;
    const operation = await this.#mutate(operationId, (op, now) => {
      claimed = false;
      if (op.status !== "authorized") return NO_CHANGE; // someone else already dispatched it
      op.status = "dispatching";
      op.pendingCommand = { id: `${op.id}:start:${op.revision}`, type: "start", status: "pending", requestedAt: now };
      op.history.push(event("dispatch_requested", now, { commandId: op.pendingCommand.id }));
      claimed = true;
    });
    if (!claimed) return operation;

    let backend;
    try {
      backend = await this.#backend.start({
        operationId,
        delegationId: operation.delegationId,
        intent: operation.intent,
        cwd: operation.cwd,
        revision: operation.revision,
      });
    } catch (error) {
      return this.#blockUncertain(operationId, "start", error);
    }

    let cancelRequested = false;
    const started = await this.#mutate(operationId, (op, now) => {
      op.backend = backend;
      op.history.push(event("started", now, { backend }));
      cancelRequested = op.status === "cancel_requested";
      if (!cancelRequested) {
        op.status = "running";
        op.pendingCommand = null;
      }
    });
    // The user cancelled while the start was in flight. Now that a turn
    // exists, interrupt it rather than letting it run.
    return cancelRequested ? this.#sendCancel(operationId) : started;
  }

  async #sendCancel(operationId) {
    const operation = await this.#require(operationId);
    let backendReceipt;
    try {
      backendReceipt = await this.#backend.cancel({
        operationId,
        threadId: operation.backend.threadId,
        turnId: operation.backend.turnId,
      });
    } catch (error) {
      return this.#blockUncertain(operationId, "cancel", error);
    }
    return this.#markCancelled(operationId, backendReceipt);
  }

  #markCancelled(operationId, backendReceipt) {
    return this.#mutate(operationId, (op, now) => {
      op.status = "cancelled";
      op.pendingCommand = null;
      op.deliveryState = "pending";
      op.result = { summary: "The task was cancelled." };
      op.history.push(event("cancelled", now, { backendReceipt }));
    });
  }

  #blockUncertain(operationId, commandType, error) {
    return this.#mutate(operationId, (op, now) => {
      op.status = "blocked";
      op.deliveryState = "pending";
      op.result = {
        summary: `The ${commandType} command has an uncertain backend outcome and was not retried.`,
        message: error?.message ?? String(error),
      };
      op.evidence = { kind: "uncertain_backend_receipt", commandId: op.pendingCommand?.id ?? null };
      op.pendingCommand = null;
      op.history.push(event("blocked_uncertain", now, { commandType, error: op.result.message }));
    });
  }

  /**
   * Read the current operation, apply `change`, and write it back only if no
   * one else wrote in between; otherwise re-read and re-apply. `change` must
   * be safe to run more than once and may return NO_CHANGE to skip the write.
   */
  async #mutate(operationId, change) {
    for (let attempt = 0; ; attempt += 1) {
      const operation = await this.#require(operationId);
      const now = this.#clock();
      if (change(operation, now) === NO_CHANGE) return operation;
      operation.updatedAt = now;
      try {
        return await this.#store.update(operation);
      } catch (error) {
        if (!(error instanceof VersionConflictError) || attempt >= MAX_CONFLICT_RETRIES) throw error;
      }
    }
  }

  async #require(operationId) {
    const operation = await this.#store.get(operationId);
    if (!operation) throw new Error(`Unknown operation: ${operationId}`);
    return operation;
  }
}
