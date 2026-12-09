// I5 (docs/installation-boundary-plan.md, I-5): auth's installations.
//
// With INSTALLATION_REGISTRY (the pinned installation-registry secret), at
// startup auth:
//   - parses it (common's parseInstallationRegistry), refusing an invalid one;
//   - applies the leniency guard (identityLeniency: refused with a second
//     installation registered);
//   - loads each installation's act-as secret and internal keys through
//     PINNED_SECRETS (common's pinnedSecretResolver, decision A), refusing a
//     reference the service doesn't mount, a short act-as secret, or any two
//     equal values.
// Any failure throws, and auth doesn't start.
//
// Without INSTALLATION_REGISTRY, auth keeps today's single installation,
// Graffiticode, configured from INTERNAL_API_KEY(_PREVIOUS), ACT_AS_CALLERS
// and ACT_AS_GRANT_SECRET (null here; internal-auth.js and act-as-config.js
// read the environment as before). That is exactly today's behavior; the
// registry is pinned in deploy.json with its own approval, and a second
// installation is registered only after auth's floor (I7).
import {
  identityLeniency, parseInstallationRegistry,
} from "@graffiticode/common/installations";
import { loadInstallationCredentials, pinnedSecretResolver } from "@graffiticode/common/installation-auth";

export const INSTALLATION_REGISTRY_ENV = "INSTALLATION_REGISTRY";

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ log?: (line: string) => void }} [options]
 * @returns {{ registry: any, credentials: any, revision: number } | null}
 */
export const buildInstallations = (env = process.env, { log = line => console.log(line) } = {}) => {
  const text = env[INSTALLATION_REGISTRY_ENV];
  if (typeof text !== "string" || text.trim() === "") {
    log(JSON.stringify({ event: "installation-registry", configured: false }));
    return null;
  }
  const registry = parseInstallationRegistry(text);
  identityLeniency(registry, env);
  const credentials = loadInstallationCredentials(registry, pinnedSecretResolver(env));
  log(JSON.stringify({ event: "installation-registry", configured: true, revision: registry.revision, installations: Object.keys(registry.installations) }));
  return { registry, credentials, revision: registry.revision };
};
