// D-3 (docs/service-scope-contract.md): a service job's scope and admission
// deadline, the API's half. Inert until SERVICE_SCOPES=on here and on Policy.
//
//   - Only a request whose X-Caller-Identity verified may carry one
//     (installation.js attests the caller to Policy in X-Graffiticode-Caller;
//     Policy decides whether it is a `serviceRuntime` caller). Leniency never
//     stands in for it.
//   - A scoped allocation goes to Policy's own route, POST /v1/commands/scoped,
//     which an older Policy answers 404, allocating nothing
//     (policy-commands.js).
//   - Policy echoes the bound `scopeDigest` and `deadline`. They are checked
//     before anything runs: a missing or different echo runs nothing
//     (ScopeEchoMismatch). The record is marked `serviceScopes: 1`, so no
//     older worker can run it, and Policy checks every effect against the
//     stored scope.

import { normalizeDeadline, parseServiceScope } from "@graffiticode/common/service-scope";
import { currentInstallation } from "../installation.js";

export const SERVICE_SCOPES_ENV = "SERVICE_SCOPES";

// on, or off or unset; anything else stops startup, as Policy's does.
export const parseServiceScopes = (env = process.env) => {
  const value = env[SERVICE_SCOPES_ENV];
  if (value === undefined || value === "" || value === "off") return false;
  if (value === "on") return true;
  throw new Error(`${SERVICE_SCOPES_ENV} must be on or off`);
};

// A request's scope and deadline, as it sent them: null when it sent
// neither. Either alone is still a claim (Policy refuses one without the
// other), never dropped.
export const requestedScope = body => {
  const serviceScope = body?.serviceScope;
  const deadline = body?.deadline;
  if (serviceScope === undefined && deadline === undefined) return null;
  return { serviceScope, deadline };
};

// Whether a request may carry a scope here, as a refusal reason or null:
// disabled while SERVICE_SCOPES is off, and unverified without a verified
// service identity. The claim's own form, the caller's `serviceRuntime`
// mark and the horizon are Policy's.
export const scopeRefusal = ({ enabled, found = currentInstallation() }) => {
  if (!enabled) return "service-scopes-disabled";
  if (found?.identity !== "verified" || typeof found.email !== "string") return "service-scope-unverified";
  return null;
};

// What Policy must echo for a claim: its canonical digest (the original's,
// for a repair naming no scope) and its normalized deadline. Null when the
// claim is malformed: Policy refuses it, and nothing is echoed.
export const expectedEcho = ({ serviceScope, deadline }, inherited = null) => {
  if (serviceScope === undefined) {
    const normalized = normalizeDeadline(deadline);
    return inherited && normalized ? { scopeDigest: inherited, deadline: normalized } : null;
  }
  const parsed = parseServiceScope(serviceScope, deadline);
  return "field" in parsed ? null : { scopeDigest: parsed.scopeDigest, deadline: parsed.deadline };
};

// The scope digest an original's own read confirms it stores, or null. A
// repair's scope is checked against it before Policy is asked: an older
// Policy's repair route ignores the scope fields and would allocate an
// unscoped repair, which the echo check stops running now but recovery could
// run later. Only an original that confirms a stored scope (only a Policy
// with the scoped route makes one) may have a scoped repair.
export const storedScopeDigest = command => {
  const digest = command?.scopeDigest;
  return typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest) ? digest : null;
};

// A scoped allocation Policy answered without the binding it was asked for:
// nothing runs.
export class ScopeEchoMismatch extends Error {
  constructor() {
    super("policy did not confirm the service scope it bound");
    this.name = "ScopeEchoMismatch";
  }
}

// Throws ScopeEchoMismatch unless Policy's answer echoes `expected` exactly.
export const checkEcho = (answer, expected) => {
  if (!expected || answer?.scopeDigest !== expected.scopeDigest || answer?.deadline !== expected.deadline) throw new ScopeEchoMismatch();
};
