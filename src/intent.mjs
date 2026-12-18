// Classifies only operation-control speech about an already running task.
// New work is never created here: it starts from an explicit client-delegation
// event. The patterns are deliberately narrow. When in doubt the utterance is
// "conversation", because a missed correction costs one repeat while a false
// one silently rewrites the user's task.

const CANCEL_TASK = [
  /\b(?:cancel|abort|kill) (?:that|this|the|my)?\s*(?:task|work|job|operation|request)\b/i,
  /\bstop (?:that|this|the|my) (?:task|work|job|operation|request)\b/i,
  /\bdon['’]?t (?:continue|finish|run) (?:that|this|the)?\s*(?:task|work|job|operation|request)\b/i,
];

const STOP_SPEAKING = [
  /\bstop (?:talking|speaking)\b/i,
  /\bbe quiet\b/i,
  /^\s*hold on\b/i,
  /\bpause (?:speaking|your voice|the audio)\b/i,
];

const STATUS = [
  /\bwhat(?:'s| is) happening\b/i,
  /\bwhat(?:'s| is) the status\b/i,
  /\bhow(?:'s| is) (?:that|the task|the work) going\b/i,
  /\bgive me (?:a )?status\b/i,
];

// A correction must open with an explicit marker and carry an instruction.
const STEER = /^\s*(?:actually|instead|correction|change of plan|scratch that)\b[\s,:;.-]*(\S.{2,})$/i;

export function classifyControlIntent(text) {
  const normalized = String(text ?? "").trim();
  if (!normalized) return { kind: "conversation", text: normalized };

  // Cancellation names the work explicitly, so it is checked first: in
  // "Hold on, cancel the task" the cancel must not be lost to "hold on".
  // The controller also stops speech when it cancels.
  if (CANCEL_TASK.some((pattern) => pattern.test(normalized))) {
    return { kind: "cancel_task", text: normalized };
  }
  // Yielding the conversational floor never touches the work.
  if (STOP_SPEAKING.some((pattern) => pattern.test(normalized))) {
    return { kind: "stop_speaking", text: normalized };
  }
  if (STATUS.some((pattern) => pattern.test(normalized))) {
    return { kind: "status", text: normalized };
  }
  if (STEER.test(normalized)) {
    return { kind: "steer_task", text: normalized };
  }
  return { kind: "conversation", text: normalized };
}
