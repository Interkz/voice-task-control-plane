import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const EMPTY_STATE = Object.freeze({ schemaVersion: 1, operations: {} });

function clone(value) {
  return structuredClone(value);
}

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
      const raw = await readFile(this.#filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed.schemaVersion !== 1 || typeof parsed.operations !== "object") {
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
    const operation = Object.values(this.#state.operations).find(
      (candidate) => candidate.delegationId === delegationId,
    );
    return operation ? clone(operation) : null;
  }

  async list() {
    return clone(Object.values(this.#state.operations));
  }

  async put(operation) {
    if (!operation?.id) throw new Error("Operation id is required.");
    this.#state.operations[operation.id] = clone(operation);
    await this.#flush();
    return clone(operation);
  }

  async #flush() {
    const snapshot = JSON.stringify(this.#state, null, 2) + "\n";
    const temporaryPath = `${this.#filePath}.tmp`;
    this.#writeChain = this.#writeChain.then(async () => {
      await writeFile(temporaryPath, snapshot, "utf8");
      await rename(temporaryPath, this.#filePath);
    });
    return this.#writeChain;
  }
}
