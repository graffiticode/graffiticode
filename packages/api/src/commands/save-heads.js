// M1/W6 (docs/m1-w6-service-worker-design.md §6): the API's half of the save
// head. Inert until SAVE_HEADS=on here and on Policy: off, every save-head
// route is refused `save-heads-disabled` before anything is read or
// allocated, and an older Policy, which has no such routes, allocates
// nothing (policy-commands.js).
//
//   GET  /command/save-heads/:identity            resolve, read only
//   POST /command/save-heads/:identity/attempts   submit: attempt 1, or the attempt there
//   POST /command/save-heads/:identity/retries    { fromAttempt }  claim n + 1 from a failed n
//
// A save's attempt keys are Policy's, derived from the identity and the
// attempt number: a request never names one. Policy holds the head, decides
// the attempt and allocates it in one transaction; the API runs the attempt
// only when it is the request's own (`new`, or `reused` as POST /command's
// retry is). An `adoptable` attempt, the same save under another scope or
// deadline, is answered with its reference and never run here, and a legacy
// attempt is answered, never run through the legacy compile path (D-5).

export const SAVE_HEADS_ENV = "SAVE_HEADS";

// on, or off or unset; anything else stops startup, as Policy's does.
export const parseSaveHeads = (env = process.env) => {
  const value = env[SAVE_HEADS_ENV];
  if (value === undefined || value === "" || value === "off") return false;
  if (value === "on") return true;
  throw new Error(`${SAVE_HEADS_ENV} must be on or off`);
};

// A save identity: the saveWriteKey digest (Policy's SAVE_IDENTITY_RE).
export const SAVE_IDENTITY_RE = /^[a-f0-9]{64}$/;
// The largest attempt number Policy keeps (MAX_SAVE_ATTEMPT).
export const MAX_SAVE_ATTEMPT = 9999;

// A retry's `fromAttempt`: an integer attempt number, else null.
export const parseFromAttempt = value => (Number.isInteger(value) && value >= 1 && value <= MAX_SAVE_ATTEMPT ? value : null);

// An execution reference, allowlisted: a command's id or a legacy
// invocation's, nothing else Policy keeps.
export const publicRef = ref => {
  if (ref?.protocol === "command" && typeof ref.commandId === "string") {
    return { protocol: "command", commandId: ref.commandId, statusUrl: `/command/${encodeURIComponent(ref.commandId)}` };
  }
  if (ref?.protocol === "legacy" && typeof ref.invocationId === "string") return { protocol: "legacy", invocationId: ref.invocationId };
  return null;
};

// GET's answer: the head (`source: "head"`), attempt 1's key from before the
// head (`source: "key"`), or none.
export const resolvedAnswer = found => {
  const ref = found?.found ? publicRef(found.ref) : null;
  if (!ref || !Number.isInteger(found.attempt)) return { found: false };
  return { found: true, attempt: found.attempt, source: found.source === "key" ? "key" : "head", ref };
};

// Whether a submit or claim may meet new work, so the capability preflight
// runs first: a submit finding no attempt, or a claim finding the head still
// at the attempt it claims from. Anything else is an attempt that exists
// already, answered from its record whatever today's preflight says.
export const mayAllocate = ({ op, resolved, fromAttempt = null }) =>
  !resolved.found || (op === "retry" && resolved.attempt <= fromAttempt);
