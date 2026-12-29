// An instance's handle (docs/form-state-and-instances.md §3.4, plan Phase 3):
//
//   h1.<base64url(JSON { id, state })>
//
// `id` is the program (the chain id) the state was saved for, `state` the id
// of its document in the `states` collection. Only the API reads one. It
// carries no authority: a read or a save with a handle is checked against the
// request's own chain, the state's stored program and the state's ACL
// (instance-state.js bindState), so a forged or borrowed handle names nothing
// its holder couldn't already read.

import { stateRefusal } from "./instance-state-refusal.js";

const PREFIX = "h1.";
// A handle is a chain id and a digest; anything much longer isn't one.
export const MAX_HANDLE = 4096;
const STATE_ID_RE = /^[0-9a-f]{64}$/;

/** @param {{ id: string, state: string }} parts */
export const encodeHandle = ({ id, state }) =>
  `${PREFIX}${Buffer.from(JSON.stringify({ id, state }), "utf8").toString("base64url")}`;

// The handle's parts, or a refusal (state-not-found: a handle that isn't one
// names no state the caller can read, and says nothing more).
/** @param {unknown} handle @returns {{ id: string, state: string }} */
export const parseHandle = handle => {
  const bad = () => stateRefusal("state-not-found", "the handle names no state");
  if (typeof handle !== "string" || handle.length > MAX_HANDLE || !handle.startsWith(PREFIX)) throw bad();
  const body = handle.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) throw bad();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      typeof parsed.id !== "string" || !parsed.id || typeof parsed.state !== "string" || !STATE_ID_RE.test(parsed.state) ||
      Object.keys(parsed).length !== 2) {
    throw bad();
  }
  return { id: parsed.id, state: parsed.state };
};
