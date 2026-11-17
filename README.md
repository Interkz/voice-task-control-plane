# Voice task control plane

When a realtime voice assistant hands work to a coding agent, the conversation is the unreliable part. People interrupt, correct themselves mid-task, say "stop" when they mean "stop talking", ask for status, or hang up before the work finishes. This is a small control plane that sits between the two. It makes delegated tasks **exactly-once, steerable, cancellable and durably returned**, and it **fails closed** when it can't tell what happened.

Written for OpenAI's GPT-Live voice frontend and the Codex App Server, but the controller is transport-agnostic.

## Run it

Requires Node.js 22 or newer. No dependencies, API keys or network.

```bash
npm test          # 9 unit tests
npm run replay    # 10 regression scenarios
```

```text
PASS stop-speaking-is-not-cancellation
PASS explicit-cancel-is-idempotent
PASS correction-steers-existing-turn
PASS stale-completion-cannot-win
PASS duplicate-delegation-dispatches-once
PASS status-question-does-not-dispatch
PASS approval-gates-dispatch
PASS disconnect-still-gets-durable-return
PASS append-ack-is-not-delivery
PASS delivery-is-idempotent

10/10 scenarios passed.
```

Each scenario is a failure observed in real voice-to-agent use, replayed deterministically from [`fixtures/scenarios.json`](fixtures/scenarios.json).

## Design

```text
continuous audio
      |
      v
voice frontend -- transcript + client delegation --> TaskController
      ^                                                   |
      |                                                   v
spoken commentary                                  durable TaskStore
      |                                                   |
      +-------- verified result <-- coding agent  <-------+
                              |
                              +--> durable receipt + readback
```

The decisions that matter:

- **Idempotency key from the caller.** A task is created only from an explicit client-delegation event, and its delegation ID is the idempotency key. Duplicate delegations return the existing operation and never dispatch twice. Transcript fragments and status questions never create work.
- **Write intent before side effects.** Before calling the backend, the controller persists the operation as `dispatching` with a pending command ID. Only the backend's receipt moves it to `running`.
- **Fail closed on uncertainty.** On restart, any operation still `dispatching`, `steering` or `cancel_requested` may or may not have reached the agent. Retrying could duplicate work, so `reconcileUncertainCommands()` marks it `blocked` and surfaces it instead of guessing.
- **Optimistic concurrency.** Every operation carries a revision. Steering and cancellation require the expected revision, and a completion for an older revision is rejected (`stale_revision`), so a late result can't overwrite a correction.
- **Two separate state machines.** Execution (`authorized → dispatching → running → completed / cancelled / blocked`) is tracked apart from delivery (`pending → delivered`). A task can finish while the user is disconnected and still be delivered later. Delivery counts only when a durable sink returns a verified receipt, and an "appended to context" acknowledgement is not proof it was heard.
- **"Stop" is not "cancel".** Interrupting speech only yields the conversational floor. Cancelling backend work takes an explicit cancel intent plus an actual interrupt receipt from the agent, and repeated cancels are idempotent.
- **Completion needs evidence.** A task can't be marked complete without evidence attached, so a conversational "done" doesn't count.
- **Approval gates.** Work flagged as needing approval stays in `awaiting_approval` until it is approved.

## Code

| File | Lines | Role |
|---|---|---|
| [`src/controller.mjs`](src/controller.mjs) | ~300 | Task lifecycle, revisions, steering, cancellation, delivery, restart reconciliation |
| [`src/task-store.mjs`](src/task-store.mjs) | ~60 | JSON store with serialized, atomic (temp file + rename) writes |
| [`src/intent.mjs`](src/intent.mjs) | ~45 | Classifies an utterance: stop speaking, status, steer, cancel or conversation |
| [`src/delivery.mjs`](src/delivery.mjs) | ~70 | Durable result delivery with receipts |
| [`src/live-events.mjs`](src/live-events.mjs) | ~70 | Builders for voice-frontend delegation and commentary events |
| [`src/adapters/codex-app-server.mjs`](src/adapters/codex-app-server.mjs) | ~160 | JSON-RPC adapter: `thread/start`, `turn/start`, `turn/steer`, `turn/interrupt` |
| [`src/replay.mjs`](src/replay.mjs) | ~160 | Deterministic scenario runner |

## Status

| Boundary | Status |
|---|---|
| Task lifecycle | Verified by the unit tests and the 10 replays |
| Voice-frontend event shapes | Checked against the published event names and fields |
| Codex transport | JSON-RPC handshake verified against a local `codex app-server`; a full model turn has not been exercised |
| Live audio session | Not yet run end to end |

The store is a single JSON file, which suits one local coordinator. A multi-process deployment would need a database with conditional writes on the revision field.
