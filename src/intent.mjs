const STOP_SPEAKING = [
  /\bstop (?:talking|speaking)\b/i,
  /\bbe quiet\b/i,
  /\bhold on\b/i,
  /\bpause (?:speaking|your voice|the audio)\b/i,
];

const CANCEL_TASK = [
  /\b(?:cancel|abort) (?:that|this|the)?\s*(?:task|work|job|operation)\b/i,
  /\bstop (?:that|this|the) (?:task|work|job|operation)\b/i,
  /\bdon['’]?t continue (?:that|this|the)?\s*(?:task|work|job|operation)\b/i,
];

const STATUS = [
  /\bwhat(?:'s| is) happening\b/i,
  /\bwhat(?:'s| is) the status\b/i,
  /\bhow(?:'s| is) (?:that|the task|the work) going\b/i,
  /\bgive me (?:a )?status\b/i,
];

const STEER = [
  /^\s*(?:actually|instead|correction|change of plan)\b/i,
  /\bfocus on\b/i,
  /\bnot .+;?\s*(?:use|do|make|focus)\b/i,
];

/**
 * Classifies only operation-control speech. New work is created from an
 * explicit GPT-Live client delegation, not from arbitrary transcript deltas.
 */
export function classifyControlIntent(text) {
  const normalized = String(text ?? "").trim();
  if (!normalized) return { kind: "conversation", text: normalized };

  // Yielding the conversational floor is deliberately checked before task
  // cancellation. "Stop talking" must never become "stop the work".
  if (STOP_SPEAKING.some((pattern) => pattern.test(normalized))) {
    return { kind: "stop_speaking", text: normalized };
  }

  if (CANCEL_TASK.some((pattern) => pattern.test(normalized))) {
    return { kind: "cancel_task", text: normalized };
  }

  if (STATUS.some((pattern) => pattern.test(normalized))) {
    return { kind: "status", text: normalized };
  }

  if (STEER.some((pattern) => pattern.test(normalized))) {
    return { kind: "steer_task", text: normalized };
  }

  return { kind: "conversation", text: normalized };
}
