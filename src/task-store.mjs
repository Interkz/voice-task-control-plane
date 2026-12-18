import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const EMPTY_STATE = Object.freeze({ schemaVersion: 2, operations: {} });

function clone(value) {
  return structuredClone(value);
}

/** A second operation was created for a delegation ID that already has one. */
export class DuplicateDelegationError extends Error {
  constructor(delegationId) {
    super(`Delegation ${delegationId} already has an operation.`);
    this.delegationId = delegationId;
  }
}

/** The operation changed since it was read; re-read and try again. */
export class VersionConflictError extends Error {
  constructor(operationId, expected, actual) {
    super(`Operation ${operationId} is at version ${actual}, expected ${expected}.`);
    this.operationId = operationId;
  }
}

/**
 * Single-process JSON store with the two guarantees the controller relies on:
 *
 * - `create` enforces one operation per delegation ID (a unique constraint).
 * - `update` is compare-and-set on `version`, so concurrent read-modify-write
 *   cycles cannot silently overwrite each other.
 *
 * Both checks run synchronously before the first `await`, which makes them
 * atomic on Node's single thread. Writes are serialized and atomic on disk
 * (temp file + rename). A multi-process deployment would move these two
 * checks into a database (unique index + conditional update).
 */
export class JsonTaskStore {
  #filePath;
  #state = clone(EMPTY_STATE);
  #writeChain = Promise.resolve();

  constructor(filePath) {
    if (!filePath) throw new Error("A task-store file path is required.");
    this.#filePath = filePath;
  }

  async init() {
    await mkdir(dirname(this.#filePath), { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.#filePath, "utf8"));
      if (parsed.schemaVersion !== 2 || typeof parsed.operations !== "object") {
        throw new Error("Unsupported or malformed task-store schema.");
      }
      this.#state = parsed;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await this.#flush();
    }
    return this;
  }

  async get(operationId) {
    const operation = this.#state.operations[operationId];
    return operation ? clone(operation) : null;
  }

  async findByDelegationId(delegationId) {
    const operation = this.#findByDelegation(delegationId);
    return operation ? clone(operation) : null;
  }

  async list() {
    return clone(Object.values(this.#state.operations));
  }

  async create(operation) {
    if (!operation?.id) throw new Error("Operation id is required.");
    if (this.#state.operations[operation.id]) throw new Error(`Operation ${operation.id} already exists.`);
    if (this.#findByDelegation(operation.delegationId)) {
      throw new DuplicateDelegationError(operation.delegationId);
    }
    const stored = { ...clone(operation), version: 1 };
    this.#state.operations[stored.id] = stored;
    await this.#flush();
    return clone(stored);
  }

  async update(operation) {
    const current = this.#state.operations[operation?.id];
    if (!current) throw new Error(`Unknown operation: ${operation?.id}`);
    if (current.version !== operation.version) {
      throw new VersionConflictError(operation.id, operation.version, current.version);
    }
    const stored = { ...clone(operation), version: current.version + 1 };
    this.#state.operations[stored.id] = stored;
    await this.#flush();
    return clone(stored);
  }

  #findByDelegation(delegationId) {
    return Object.values(this.#state.operations).find((candidate) => candidate.delegationId === delegationId);
  }

  #flush() {
    const snapshot = JSON.stringify(this.#state, null, 2) + "\n";
    const temporaryPath = `${this.#filePath}.tmp`;
    // A failed write must not poison every later write, so the chain recovers;
    // the caller of the failed write still receives the error.
    const write = this.#writeChain.catch(() => {}).then(async () => {
      await writeFile(temporaryPath, snapshot, "utf8");
      await rename(temporaryPath, this.#filePath);
    });
    this.#writeChain = write;
    return write;
  }
}
