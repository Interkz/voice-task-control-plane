import test from "node:test";
import assert from "node:assert/strict";
import { classifyControlIntent } from "../src/intent.mjs";

test("stop talking is not classified as task cancellation", () => {
  assert.equal(classifyControlIntent("Stop talking for a second").kind, "stop_speaking");
  assert.equal(classifyControlIntent("Cancel that task").kind, "cancel_task");
});

test("status and correction utterances are recognized", () => {
  assert.equal(classifyControlIntent("What's happening?").kind, "status");
  assert.equal(classifyControlIntent("Actually, focus on failing tests").kind, "steer_task");
});

test("ordinary transcript fragments do not create work", () => {
  assert.equal(classifyControlIntent("The weather is unusually nice").kind, "conversation");
});
