import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { TaskController } from "./controller.mjs";
import { ResultDelivery } from "./delivery.mjs";
import { JsonTaskStore } from "./task-store.mjs";

export class RecordingBackend {
  starts = [];
  steers = [];
  cancels = [];

  async start(request) {
    this.starts.push(structuredClone(request));
    return { threadId: `thread_${request.operationId}`, turnId: `turn_${request.operationId}` };
  }

  async steer(request) {
    this.steers.push(structuredClone(request));
    return { accepted: true, turnId: request.turnId };
  }

  async cancel(request) {
    this.cancels.push(structuredClone(request));
    return { accepted: true, turnId: request.turnId };
  }
}

export class RecordingLive {
  connected = true;
  events = [];
  stops = 0;

  isConnected() {
    return this.connected;
  }

  async send(event) {
    this.events.push(structuredClone(event));
    return { queued: true, eventId: event.event_id };
  }

  async stopSpeaking() {
    this.stops += 1;
  }
}

export class RecordingDurableSink {
  writes = [];

  async write(operation) {
    const receipt = {
      confirmed: true,
      receiptId: `receipt_${operation.id}_${this.writes.length + 1}`,
      channel: "verified_test_sink",
    };
    this.writes.push({ operation: structuredClone(operation), receipt });
    return receipt;
  }
}

function partialMatches(actual, expected, path = "result") {
  if (expected === null || typeof expected !== "object") {
    if (Object.is(actual, expected)) return [];
    return [`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
  }
  const failures = [];
  for (const [key, value] of Object.entries(expected)) {
    failures.push(...partialMatches(actual?.[key], value, `${path}.${key}`));
  }
  return failures;
}

export async function runScenario(scenario) {
  const directory = await mkdtemp(join(tmpdir(), "voice-spine-"));
  try {
    const store = await new JsonTaskStore(join(directory, "tasks.json")).init();
    const backend = new RecordingBackend();
    const live = new RecordingLive();
    const durable = new RecordingDurableSink();
    const delivery = new ResultDelivery({ live, durableSink: durable });
    let clockTick = 0;
    const controller = new TaskController({
      store,
      backend,
      live,
      delivery,
      idFactory: () => scenario.id,
      clock: () => `2026-09-12T12:00:${String(clockTick++).padStart(2, "0")}Z`,
    });

    let activeOperationId = null;
    for (const step of scenario.steps) {
      if (step.type === "delegate") {
        const started = await controller.startTask({
          delegationId: step.delegationId ?? `delegation_${scenario.id}`,
          intent: step.intent ?? scenario.intent,
          cwd: step.cwd ?? "C:/workspace",
          approvalRequired: step.approvalRequired ?? false,
          approved: step.approved ?? false,
        });
        activeOperationId = started.operation.id;
      } else if (step.type === "duplicate_delegate") {
        await controller.startTask({
          delegationId: step.delegationId ?? `delegation_${scenario.id}`,
          intent: step.intent ?? scenario.intent,
          cwd: step.cwd ?? "C:/workspace",
        });
      } else if (step.type === "approve") {
        await controller.approveTask(activeOperationId);
      } else if (step.type === "say") {
        await controller.handleUtterance({ text: step.text, activeOperationId });
      } else if (step.type === "complete") {
        const current = await controller.get(activeOperationId);
        await controller.completeTask(activeOperationId, {
          revision: step.revision === "current" || step.revision === undefined ? current.revision : step.revision,
          result: step.result ?? { summary: "Verified work finished." },
          evidence: step.evidence ?? { kind: "test_receipt", value: scenario.id },
        });
      } else if (step.type === "deliver") {
        await controller.deliverResult(activeOperationId);
      } else if (step.type === "deliver_pending") {
        await controller.deliverPending();
      } else if (step.type === "disconnect") {
        live.connected = false;
      } else if (step.type === "reconnect") {
        live.connected = true;
      } else if (step.type === "append_ack") {
        // Deliberately no state mutation: a GPT-Live append acknowledgment is
        // not proof that the user heard a result.
      } else {
        throw new Error(`Unknown scenario step: ${step.type}`);
      }
    }

    const operation = activeOperationId ? await controller.get(activeOperationId) : null;
    const actual = {
      operation,
      backend: {
        starts: backend.starts.length,
        steers: backend.steers.length,
        cancels: backend.cancels.length,
      },
      live: { connected: live.connected, events: live.events.length, stops: live.stops },
      durable: { writes: durable.writes.length },
    };
    const failures = partialMatches(actual, scenario.expect);
    return { id: scenario.id, passed: failures.length === 0, failures, actual };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function runScenarios(filePath) {
  const scenarios = JSON.parse(await readFile(filePath, "utf8"));
  const results = [];
  for (const scenario of scenarios) results.push(await runScenario(scenario));
  return results;
}

async function main() {
  const filePath = resolve(process.argv[2] ?? "fixtures/scenarios.json");
  const results = await runScenarios(filePath);
  for (const result of results) {
    process.stdout.write(`${result.passed ? "PASS" : "FAIL"} ${result.id}\n`);
    for (const failure of result.failures) process.stdout.write(`  ${failure}\n`);
  }
  const passed = results.filter((result) => result.passed).length;
  process.stdout.write(`\n${passed}/${results.length} scenarios passed.\n`);
  if (passed !== results.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
