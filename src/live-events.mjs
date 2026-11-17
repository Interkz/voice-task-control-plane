import { randomUUID } from "node:crypto";

function validateAppend({ delegationId, content }) {
  if (delegationId === undefined) {
    throw new Error("delegationId is required; use null for session-wide context.");
  }
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("Append content must be a non-empty string.");
  }
  // The API limit is token-based (500 tokens). This conservative character
  // guard catches accidental large payloads; callers still need token-aware
  // validation when they add a tokenizer.
  if (content.length > 1600) {
    throw new Error("Append content exceeds the prototype's conservative size limit.");
  }
}

export function clientDelegationSession({
  voice = "marin",
  instructions,
  store = true,
} = {}) {
  return {
    model: "gpt-live-1",
    voice,
    delegation: { type: "client" },
    ...(instructions ? { instructions } : {}),
    store,
  };
}

export function commentaryAppend({
  eventId = `result_${randomUUID()}`,
  delegationId,
  content,
}) {
  validateAppend({ delegationId, content });
  return {
    type: "session.commentary.append",
    event_id: eventId,
    delegation_id: delegationId,
    content,
  };
}

export function thinkingAppend({
  eventId = `progress_${randomUUID()}`,
  delegationId,
  content,
}) {
  validateAppend({ delegationId, content });
  return {
    type: "session.thinking.append",
    event_id: eventId,
    delegation_id: delegationId,
    content,
  };
}

export function isClientDelegation(event) {
  return (
    event?.type === "session.delegation.created" &&
    event?.delegation?.target === "client" &&
    typeof event?.delegation?.id === "string"
  );
}

export function isAppendAcknowledgement(event) {
  return [
    "session.commentary.appended",
    "session.thinking.appended",
    "session.instructions.appended",
  ].includes(event?.type);
}
