import { randomUUID } from "node:crypto";
import { classifyControlIntent } from "./intent.mjs";

const TERMINAL = new Set(["completed", "cancelled", "failed", "blocked"]);

function event(type, at, details = {}) {
  return { type, at, ...details };
}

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
    if (!delegationId) throw new Error("delegationId is required for exact-once dispatch.");
    if (!intent?.trim()) throw new Error("intent is required.");

    const existing = await this.#store.findByDelegationId(delegationId);
    if (existing) return { operation: existing, duplicate: true };

    const now = this.#clock();
    let operation = {
      id: `op_${this.#idFactory()}`,
      delegationId,
      intent: intent.trim(),
      cwd: cwd ?? null,
      revision: 1,
      status: approvalRequired && !approved ? "awaiting_approval" : "authorized",
      deliveryState: "not_ready",
      backend: null,
      result: null,
      evidence: null,
      createdAt: now,
      updatedAt: now,
      history: [
        event("created", now, { revision: 1 }),
        event(approvalRequired && !approved ? "approval_required" : "authorized", now),
      ],
    };
    await this.#store.put(operation);

    if (operation.status === "awaiting_approval") {
      return { operation, duplicate: false };
    }

    operation = await this.#dispatch(operation);
    return { operation, duplicate: false };
  }

  async approveTask(operationId) {
    let operation = await this.#require(operationId);
    if (operation.status !== "awaiting_approval") return operation;
    const now = this.#clock();
    operation.status = "authorized";
    operation.updatedAt = now;
    operation.history.push(event("authorized", now));
    await this.#store.put(operation);
    return this.#dispatch(operation);
  }

  async steerTask(operationId, { intent, expectedRevision }) {
    let operation = await this.#require(operationId);
    if (operation.status !== "running") {
      throw new Error(`Cannot steer operation in ${operation.status} state.`);
    }
    if (operation.revision !== expectedRevision) {
      throw new Error(`Stale revision: expected ${expectedRevision}, current ${operation.revision}.`);
    }

    const nextRevision = operation.revision + 1;
    const now = this.#clock();
    operation.intent = intent.trim();
    operation.revision = nextRevision;
    operation.status = "steering";
    operation.updatedAt = now;
    operation.pendingCommand = {
      id: `${operation.id}:steer:${nextRevision}`,
      type: "steer",
      status: "pending",
      requestedAt: now,
    };
    operation.history.push(event("steer_requested", now, { revision: nextRevision, commandId: operation.pendingCommand.id }));
    await this.#store.put(operation);

    try {
      const backendReceipt = await this.#backend.steer({
        operationId,
        threadId: operation.backend.threadId,
        turnId: operation.backend.turnId,
        intent: intent.trim(),
        revision: nextRevision,
      });
      const acceptedAt = this.#clock();
      operation.status = "running";
      operation.pendingCommand = null;
      operation.updatedAt = acceptedAt;
      operation.history.push(event("steered", acceptedAt, { revision: nextRevision, backendReceipt }));
      await this.#store.put(operation);
      return operation;
    } catch (error) {
      return this.#blockUncertain(operation, "steer", error);
    }
  }

  async cancelTask(operationId, { expectedRevision } = {}) {
    let operation = await this.#require(operationId);
    if (operation.status === "cancelled") return { operation, duplicate: true };
    if (TERMINAL.has(operation.status)) return { operation, duplicate: true };
    if (expectedRevision !== undefined && operation.revision !== expectedRevision) {
      throw new Error(`Stale revision: expected ${expectedRevision}, current ${operation.revision}.`);
    }

    let backendReceipt = null;
    const now = this.#clock();
    const shouldCallBackend = operation.status === "running" || operation.status === "steering";
    operation.status = "cancel_requested";
    operation.updatedAt = now;
    operation.pendingCommand = {
      id: `${operation.id}:cancel:${operation.revision}`,
      type: "cancel",
      status: "pending",
      requestedAt: now,
    };
    operation.history.push(event("cancel_requested", now, { commandId: operation.pendingCommand.id }));
    await this.#store.put(operation);

    try {
      if (shouldCallBackend) {
        backendReceipt = await this.#backend.cancel({
          operationId,
          threadId: operation.backend.threadId,
          turnId: operation.backend.turnId,
        });
      }
      const acceptedAt = this.#clock();
      operation.status = "cancelled";
      operation.pendingCommand = null;
      operation.deliveryState = "pending";
      operation.result = { summary: "The task was cancelled." };
      operation.updatedAt = acceptedAt;
      operation.history.push(event("cancelled", acceptedAt, { backendReceipt }));
      await this.#store.put(operation);
      return { operation, duplicate: false };
    } catch (error) {
      operation = await this.#blockUncertain(operation, "cancel", error);
      return { operation, duplicate: false };
    }
  }

  async completeTask(operationId, { revision, result, evidence }) {
    let operation = await this.#require(operationId);
    if (operation.revision !== revision) {
      return { operation, accepted: false, reason: "stale_revision" };
    }
    if (operation.status === "cancelled") {
      return { operation, accepted: false, reason: "cancelled" };
    }
    if (operation.status !== "running") {
      return { operation, accepted: false, reason: `state_${operation.status}` };
    }
    if (!evidence) throw new Error("Completion evidence is required.");

    const now = this.#clock();
    operation.status = "completed";
    operation.deliveryState = "pending";
    operation.result = result;
    operation.evidence = evidence;
    operation.updatedAt = now;
    operation.history.push(event("completed", now, { revision, evidence }));
    await this.#store.put(operation);
    return { operation, accepted: true };
  }

  async deliverResult(operationId) {
    let operation = await this.#require(operationId);
    if (!TERMINAL.has(operation.status)) {
      throw new Error(`Operation ${operationId} has no terminal result to deliver.`);
    }
    if (operation.deliveryState === "delivered") {
      return { operation, duplicate: true };
    }
    if (!this.#delivery) throw new Error("No delivery adapter is configured.");

    const receipt = await this.#delivery.deliver(operation);
    const now = this.#clock();
    operation.updatedAt = now;
    operation.history.push(event("delivery_attempted", now, { receipt }));
    if (receipt.confirmed) {
      operation.deliveryState = "delivered";
      operation.deliveryReceipt = receipt;
      operation.history.push(event("delivered", now, { receiptId: receipt.receiptId }));
    }
    await this.#store.put(operation);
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
   * Fail closed after a process restart. An in-flight command may have reached
   * Codex even when its receipt did not reach this process, so automatic retry
   * could duplicate work. We surface the ambiguity instead of guessing.
   */
  async reconcileUncertainCommands() {
    const uncertainStates = new Set(["dispatching", "steering", "cancel_requested"]);
    const operations = (await this.#store.list()).filter((operation) => uncertainStates.has(operation.status));
    const reconciled = [];
    for (const operation of operations) {
      reconciled.push(await this.#blockUncertain(operation, operation.pendingCommand?.type ?? "unknown", new Error("Process restarted before receipt.")));
    }
    return reconciled;
  }

  async handleUtterance({ text, activeOperationId }) {
    const control = classifyControlIntent(text);
    if (control.kind === "stop_speaking") {
      await this.#live?.stopSpeaking?.();
      return { control, operation: activeOperationId ? await this.#store.get(activeOperationId) : null };
    }
    if (!activeOperationId || control.kind === "conversation") {
      return { control, operation: activeOperationId ? await this.#store.get(activeOperationId) : null };
    }
    if (control.kind === "status") {
      return { control, operation: await this.#store.get(activeOperationId) };
    }
    const active = await this.#require(activeOperationId);
    if (control.kind === "cancel_task") {
      const result = await this.cancelTask(activeOperationId, { expectedRevision: active.revision });
      return { control, operation: result.operation };
    }
    if (control.kind === "steer_task") {
      const operation = await this.steerTask(activeOperationId, {
        intent: control.text,
        expectedRevision: active.revision,
      });
      return { control, operation };
    }
    return { control, operation: active };
  }

  async get(operationId) {
    return this.#store.get(operationId);
  }

  async #dispatch(operation) {
    const now = this.#clock();
    operation.status = "dispatching";
    operation.pendingCommand = {
      id: `${operation.id}:start:${operation.revision}`,
      type: "start",
      status: "pending",
      requestedAt: now,
    };
    operation.updatedAt = now;
    operation.history.push(event("dispatch_requested", now, { commandId: operation.pendingCommand.id }));
    await this.#store.put(operation);

    try {
      const backend = await this.#backend.start({
        operationId: operation.id,
        delegationId: operation.delegationId,
        intent: operation.intent,
        cwd: operation.cwd,
        revision: operation.revision,
      });
      const acceptedAt = this.#clock();
      operation.backend = backend;
      operation.status = "running";
      operation.pendingCommand = null;
      operation.updatedAt = acceptedAt;
      operation.history.push(event("started", acceptedAt, { backend }));
      await this.#store.put(operation);
      return operation;
    } catch (error) {
      return this.#blockUncertain(operation, "start", error);
    }
  }

  async #blockUncertain(operation, commandType, error) {
    const now = this.#clock();
    operation.status = "blocked";
    operation.deliveryState = "pending";
    operation.result = {
      summary: `The ${commandType} command has an uncertain backend outcome and was not retried.`,
      message: error?.message ?? String(error),
    };
    operation.evidence = {
      kind: "uncertain_backend_receipt",
      commandId: operation.pendingCommand?.id ?? null,
    };
    operation.pendingCommand = null;
    operation.updatedAt = now;
    operation.history.push(event("blocked_uncertain", now, { commandType, error: operation.result.message }));
    await this.#store.put(operation);
    return operation;
  }

  async #require(operationId) {
    const operation = await this.#store.get(operationId);
    if (!operation) throw new Error(`Unknown operation: ${operationId}`);
    return operation;
  }
}
