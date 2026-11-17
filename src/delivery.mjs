import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { commentaryAppend } from "./live-events.mjs";

/**
 * Persists a result and verifies readback. In production, replace this with a
 * sink that writes to the originating Codex/ChatGPT thread and reads the
 * destination back before returning confirmed: true.
 */
export class JsonlReceiptSink {
  #filePath;

  constructor(filePath) {
    if (!filePath) throw new Error("A receipt file path is required.");
    this.#filePath = filePath;
  }

  async write(operation) {
    await mkdir(dirname(this.#filePath), { recursive: true });
    const receipt = {
      receiptId: `receipt_${randomUUID()}`,
      operationId: operation.id,
      revision: operation.revision,
      status: operation.status,
      result: operation.result,
      writtenAt: new Date().toISOString(),
    };
    await appendFile(this.#filePath, `${JSON.stringify(receipt)}\n`, "utf8");

    const readback = await readFile(this.#filePath, "utf8");
    const confirmed = readback
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .some((entry) => entry.receiptId === receipt.receiptId);

    return { ...receipt, confirmed, channel: "durable_receipt" };
  }
}

export class ResultDelivery {
  #live;
  #durableSink;

  constructor({ live = null, durableSink }) {
    if (!durableSink?.write) {
      throw new Error("A durable delivery sink with write() is required.");
    }
    this.#live = live;
    this.#durableSink = durableSink;
  }

  async deliver(operation) {
    let liveQueued = null;
    if (this.#live?.isConnected?.()) {
      const event = commentaryAppend({
        delegationId: operation.delegationId,
        content: summarizeForSpeech(operation),
      });
      liveQueued = await this.#live.send(event);
    }

    // A GPT-Live append acknowledgement proves context injection only. The
    // durable, read-back receipt is therefore the completion criterion.
    const durable = await this.#durableSink.write(operation);
    return {
      confirmed: durable.confirmed === true,
      channel: durable.channel,
      receiptId: durable.receiptId,
      liveQueued,
    };
  }
}

function summarizeForSpeech(operation) {
  const prefix = operation.status === "completed" ? "The task is complete." : `The task is ${operation.status}.`;
  const result = operation.result?.summary ?? operation.result?.message ?? "A written result is available.";
  return `${prefix} ${result}`;
}
