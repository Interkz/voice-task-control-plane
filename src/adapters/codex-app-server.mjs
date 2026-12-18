import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/**
 * Minimal JSON-RPC client for `codex app-server --stdio`.
 *
 * It intentionally exposes start/steer/cancel only. The model and the agent's
 * approval policy must be chosen by the caller; the only built-in defaults
 * are the conservative ones: writes confined to the task's working directory
 * and network access off.
 */
export class CodexAppServerBackend {
  #command;
  #args;
  #defaults;
  #process = null;
  #nextId = 1;
  #pending = new Map();
  #notifications = new Set();

  constructor({
    command = "codex",
    args = ["app-server", "--stdio"],
    model,
    approvalPolicy,
    effort = "medium",
    networkAccess = false,
  } = {}) {
    if (!model) throw new Error("model is required.");
    if (!approvalPolicy) throw new Error("approvalPolicy is required (for example \"on-request\" or \"never\").");
    this.#command = command;
    this.#args = args;
    this.#defaults = { model, effort, approvalPolicy, networkAccess };
  }

  async connect() {
    if (this.#process) return this;
    this.#process = spawn(this.#command, this.#args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const lines = createInterface({ input: this.#process.stdout });
    lines.on("line", (line) => this.#handleLine(line));
    this.#process.on("exit", (code, signal) => {
      const error = new Error(`Codex app-server exited (${code ?? signal}).`);
      for (const { reject } of this.#pending.values()) reject(error);
      this.#pending.clear();
      this.#process = null;
    });

    await this.#call("initialize", {
      clientInfo: { name: "voice-task-control-plane", title: "Voice task control plane", version: "0.1.0" },
    });
    this.#send({ method: "initialized", params: {} });
    return this;
  }

  onNotification(listener) {
    this.#notifications.add(listener);
    return () => this.#notifications.delete(listener);
  }

  async start({ intent, cwd }) {
    await this.connect();
    const threadResponse = await this.#call("thread/start", {
      model: this.#defaults.model,
      cwd,
      approvalPolicy: this.#defaults.approvalPolicy,
      personality: "friendly",
      serviceName: "voice_task_control_plane",
    });
    const threadId = threadResponse.thread.id;
    const turnResponse = await this.#call("turn/start", {
      threadId,
      input: [{ type: "text", text: intent }],
      cwd,
      approvalPolicy: this.#defaults.approvalPolicy,
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [cwd],
        networkAccess: this.#defaults.networkAccess,
      },
      model: this.#defaults.model,
      effort: this.#defaults.effort,
      summary: "concise",
      personality: "friendly",
    });
    return { threadId, turnId: turnResponse.turn.id };
  }

  async steer({ threadId, turnId, intent }) {
    const response = await this.#call("turn/steer", {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: "text", text: intent }],
    });
    return { accepted: true, turnId: response.turnId };
  }

  async cancel({ threadId, turnId }) {
    await this.#call("turn/interrupt", { threadId, turnId });
    return { accepted: true, turnId, status: "interrupt_requested" };
  }

  async close() {
    if (!this.#process) return;
    this.#process.stdin.end();
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 2_000);
      this.#process.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    if (this.#process) this.#process.kill();
    this.#process = null;
  }

  #call(method, params, timeoutMs = 30_000) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
      // Register before writing. A fast local app-server can respond in the
      // same event-loop turn; sending first would create a lost-response race.
      try {
        this.#send({ method, id, params });
      } catch (error) {
        clearTimeout(timeout);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  #send(message) {
    if (!this.#process?.stdin?.writable) throw new Error("Codex app-server is not connected.");
    this.#process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? "App-server request failed."));
      else pending.resolve(message.result);
      return;
    }
    for (const listener of this.#notifications) listener(message);
  }
}
