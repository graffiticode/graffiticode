// Installation context at Policy (installation boundary I2.1,
// docs/installation-boundary-plan.md I-1, I-2, I-3).
//
// Policy runs under one pinned registry (INSTALLATION_REGISTRY, a Secret
// Manager document), parsed by common's parser at startup; an invalid one
// stops the service. While it lists only Graffiticode, nothing here changes
// any decision.
//
// Where a request's installation comes from, and nowhere else:
//
//   - gateway routes: the API's attestation, the X-Graffiticode-Installation
//     header, read only from a caller verified in the `gateway` role. Absent,
//     the request is Graffiticode's (I-3): the API attests every request from
//     I3, and the API floor keeps an older API from serving another
//     installation. Present, it must name a registered installation
//     (`installation-unknown`). A request body never names one.
//   - console routes: the verified caller's own registry entry (I-2). A
//     caller the registry doesn't list is Graffiticode's only while the
//     registry lists nothing else; otherwise it is refused.
//   - compiler and Broker routes: none. Their work acts on the installation
//     of the record their token names, which was checked when that record or
//     token was issued.
//
//   - a service scope's issuer (D-3, docs/service-scope-contract.md): the
//     API caller the API verified, X-Graffiticode-Caller, read only from a
//     caller in the `gateway` role, then looked up in Policy's own registry.
//     It must be one of the attested installation's API callers, marked
//     `serviceRuntime: true`. Leniency never stands in for it.
//
// `attested` tells a gateway read made for a user apart from the API's own
// internal reads (sweep, recovery), which act on the record's installation
// (I-4): a read is scoped when it names a user or carries an attestation.

import { GRAFFITICODE, isInstallationId, parseInstallationRegistry, registeredInstallation, registryCallers } from "@graffiticode/common/installations";
import type { InstallationRegistry } from "@graffiticode/common/installations";

export const INSTALLATION_HEADER = "X-Graffiticode-Installation";
export const CALLER_HEADER = "X-Graffiticode-Caller";
// I3p: a preview context (tokens.ts previewContext), from the gateway, as the
// language server forwards it to /v1/preview-session.
export const PREVIEW_CONTEXT_HEADER = "X-Graffiticode-Preview-Context";
export const INSTALLATION_REGISTRY_ENV = "INSTALLATION_REGISTRY";
// D-3 audit: the gateway's own id for the request it is serving (the API's
// X-Request-Id), so Policy's record of a scoped request can be found from the
// API's response without matching times. Read only from a caller in the
// `gateway` role, and recorded only in its own field: Policy's `requestId`
// stays its own.
export const GATEWAY_REQUEST_HEADER = "X-Graffiticode-Request-Id";
// What the audit records for an attested caller the registry doesn't list
// among the installation's API callers: never the header's value.
export const UNRECOGNIZED_CALLER = "unrecognized";

export type InstallationContext = { installation: string, attested: boolean };

// The registry Policy runs under. Required: a missing or invalid document
// stops startup (I-1).
export const loadInstallationRegistry = (env: Record<string, string | undefined>): InstallationRegistry => {
  const text = env[INSTALLATION_REGISTRY_ENV];
  if (typeof text !== "string" || text.trim() === "") throw new Error(`${INSTALLATION_REGISTRY_ENV} is required`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${INSTALLATION_REGISTRY_ENV} is not JSON`);
  }
  return parseInstallationRegistry(parsed);
};

// Every caller the registry gives Policy must be one Policy already knows,
// in the same role: the registry assigns installations, POLICY_CALLERS
// assigns roles, and they must agree. Throws at startup otherwise.
export const checkRegistryCallers = (registry: InstallationRegistry, callers: Record<string, { role: string }>) => {
  for (const [email, entry] of Object.entries(registryCallers(registry, "policy"))) {
    const known = Object.prototype.hasOwnProperty.call(callers, email) ? callers[email] : null;
    if (!known) throw new Error(`registry caller ${email} (${entry.installation}) is not in POLICY_CALLERS`);
    if (known.role !== entry.role) throw new Error(`registry caller ${email} has role ${entry.role}; POLICY_CALLERS says ${known.role}`);
  }
};

// The registry a Policy built without one runs under (tests, local runs):
// Graffiticode alone, with no registered callers.
const GRAFFITICODE_ONLY = { revision: 0, callers: Object.create(null) as Record<string, { role: string, installation: string }> };

// `lenient` (I-8, common identityLeniency): a system preview with no preview
// context (I3p) is Graffiticode's only while it is set. Main reads it from
// INSTALLATION_IDENTITY_LENIENT; a Policy built without a registry (tests,
// local runs) is lenient, as it is Graffiticode alone.
export const createInstallations = (registry: InstallationRegistry | null = null, { lenient = registry === null }: { lenient?: boolean } = {}) => {
  const callers = registry ? registryCallers(registry, "policy") : GRAFFITICODE_ONLY.callers;
  const apiCallers: Record<string, { installation: string, serviceRuntime?: true }> = registry ? registryCallers(registry, "api") : Object.create(null);
  const known = (id: unknown) => (registry ? registeredInstallation(registry, id) !== null : id === GRAFFITICODE);
  return Object.freeze({
    revision: registry ? registry.revision : GRAFFITICODE_ONLY.revision,
    lenient,
    // Whether an installation is in this registry now. Work that continues
    // from a durable record or a token (snapshot, mint, execution, leases,
    // sweeps) checks its record's installation here, so withdrawing an
    // installation, or running under an older registry that never listed
    // it, stops that work without changing its records.
    registered: (id: unknown) => known(id),
    // A gateway request's installation: { context } or { refusal }.
    gateway(caller: { role?: string } | null, header: string | undefined): { context?: InstallationContext, refusal?: string } {
      if (caller?.role !== "gateway") return { context: { installation: GRAFFITICODE, attested: false } };
      if (header === undefined) return { context: { installation: GRAFFITICODE, attested: false } };
      if (!isInstallationId(header) || !known(header)) return { refusal: "installation-unknown" };
      return { context: { installation: header, attested: true } };
    },
    // A console caller's installation, from its own registry entry. With a
    // registry, a caller it doesn't list is refused, whatever else
    // POLICY_CALLERS still says about it: an installation withdrawn from the
    // registry must not leave its console acting for another (Graffiticode
    // included). Only a Policy built without a registry (tests, local runs)
    // reads an unlisted console caller as Graffiticode.
    // D-3: the service runtime issuing a scope, as { issuer } or { refusal }:
    // the verified API caller the gateway names, when the registry lists it
    // among `installation`'s API callers with `serviceRuntime: true`. Nothing
    // else issues one: no header, another installation's caller, an unmarked
    // one, or a Policy without a registry.
    serviceRuntime(caller: { role?: string } | null, header: string | undefined, installation: string): { issuer?: string, refusal?: string } {
      if (caller?.role !== "gateway" || typeof header !== "string" || !registry) return { refusal: "service-scope-unverified" };
      const entry = Object.prototype.hasOwnProperty.call(apiCallers, header) ? apiCallers[header] : null;
      if (!entry || entry.installation !== installation || entry.serviceRuntime !== true) return { refusal: "service-scope-unverified" };
      return { issuer: header };
    },
    // D-3 audit: the API caller the gateway attests (X-Graffiticode-Caller),
    // as the audit records it. The header's value when the registry lists it
    // among `installation`'s API callers (a service account, whatever its
    // role or mark); UNRECOGNIZED_CALLER for any other value, which is never
    // recorded itself; nothing when there is no header, or the caller isn't
    // in the `gateway` role. It decides nothing.
    attestedCaller(caller: { role?: string } | null, header: string | undefined, installation: string): string | undefined {
      if (caller?.role !== "gateway" || header === undefined) return undefined;
      if (!registry || typeof header !== "string") return UNRECOGNIZED_CALLER;
      const entry = Object.prototype.hasOwnProperty.call(apiCallers, header) ? apiCallers[header] : null;
      return entry && entry.installation === installation ? header : UNRECOGNIZED_CALLER;
    },
    console(caller: { email?: string, role?: string } | null): { installation?: string, refusal?: string } {
      const email = caller?.email;
      const entry = typeof email === "string" && Object.prototype.hasOwnProperty.call(callers, email) ? callers[email] : null;
      if (entry) return entry.role === caller?.role ? { installation: entry.installation } : { refusal: "installation-unknown" };
      return registry ? { refusal: "installation-unknown" } : { installation: GRAFFITICODE };
    },
  });
};
export type Installations = ReturnType<typeof createInstallations>;

// I2.2: item authority per installation (docs/installation-boundary-plan.md,
// "Item authority asks the registry entry of the record's installation").
// Graffiticode's stays ITEM_AUTHORITY_URL / ITEM_AUTHORITY_AUDIENCE, which
// must be exactly its registry entry's, so the two can't drift: a mismatch
// refuses to start, and so does a missing or empty URL, which would leave
// Graffiticode's item work without an authority (item-authority-unavailable)
// where candidate checks don't look. Every other installation's is built from
// its own entry.
// Returns installation -> lookup, or null for one the registry doesn't list.
export const checkGraffiticodeItemAuthority = (registry: InstallationRegistry, env: Record<string, string | undefined>) => {
  const url = env.ITEM_AUTHORITY_URL;
  if (typeof url !== "string" || url === "") {
    throw new Error("ITEM_AUTHORITY_URL is required: Graffiticode's registry itemAuthority");
  }
  const audience = env.ITEM_AUTHORITY_AUDIENCE || url;
  const entry = registry.installations[GRAFFITICODE].itemAuthority;
  if (entry.url !== url || entry.audience !== audience) {
    throw new Error("ITEM_AUTHORITY_URL and ITEM_AUTHORITY_AUDIENCE must be Graffiticode's registry itemAuthority");
  }
};
export const itemAuthoritiesFrom = <T>(registry: InstallationRegistry, build: (authority: { url: string, audience: string }) => T): ((installation: string) => T | null) => {
  const byId = new Map<string, T>();
  for (const entry of Object.values(registry.installations)) {
    if (entry.id !== GRAFFITICODE) byId.set(entry.id, build(entry.itemAuthority));
  }
  return installation => byId.get(installation) ?? null;
};
