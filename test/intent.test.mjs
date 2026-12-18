import test from "node:test";
import assert from "node:assert/strict";
import { classifyControlIntent } from "../src/intent.mjs";

const kind = (text) => classifyControlIntent(text).kind;

test("stop talking is not classified as task cancellation", () => {
  assert.equal(kind("Stop talking for a second"), "stop_speaking");
  assert.equal(kind("Hold on"), "stop_speaking");
  assert.equal(kind("Cancel that task"), "cancel_task");
});

test("an explicit cancel is not swallowed by a leading interruption", () => {
  assert.equal(kind("Hold on, cancel the task"), "cancel_task");
  assert.equal(kind("Stop talking and abort the job"), "cancel_task");
});

test("status and correction utterances are recognized", () => {
  assert.equal(kind("What's happening?"), "status");
  assert.equal(kind("Actually, focus on failing tests"), "steer_task");
  assert.equal(kind("Instead: use the REST endpoint"), "steer_task");
});

test("ordinary speech is conversation, not a correction", () => {
  for (const text of [
    "The weather is unusually nice",
    "I'm not sure what you do here",
    "I need to focus on dinner",
    "It's not hard to use, I think",
    "Actually",
    "I was going to hold on to that idea",
  ]) {
    assert.equal(kind(text), "conversation", text);
  }
});
