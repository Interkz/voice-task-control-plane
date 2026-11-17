import test from "node:test";
import assert from "node:assert/strict";
import {
  clientDelegationSession,
  commentaryAppend,
  isAppendAcknowledgement,
  isClientDelegation,
} from "../src/live-events.mjs";

test("session config selects GPT-Live client delegation", () => {
  assert.deepEqual(clientDelegationSession({ voice: "marin" }), {
    model: "gpt-live-1",
    voice: "marin",
    delegation: { type: "client" },
    store: true,
  });
});

test("commentary append preserves the opaque delegation id", () => {
  const event = commentaryAppend({ eventId: "result_1", delegationId: "item_opaque", content: "Verified result." });
  assert.deepEqual(event, {
    type: "session.commentary.append",
    event_id: "result_1",
    delegation_id: "item_opaque",
    content: "Verified result.",
  });
});

test("delegation and append acknowledgements remain distinct", () => {
  assert.equal(isClientDelegation({ type: "session.delegation.created", delegation: { id: "item_1", target: "client" } }), true);
  assert.equal(isAppendAcknowledgement({ type: "session.commentary.appended" }), true);
  assert.equal(isAppendAcknowledgement({ type: "session.delegation.created" }), false);
});
