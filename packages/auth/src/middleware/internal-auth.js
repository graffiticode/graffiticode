import { createHash, timingSafeEqual } from "node:crypto";
import { UnauthorizedError } from "@graffiticode/common/errors";
import { GRAFFITICODE } from "@graffiticode/common/installations";
import { INTERNAL_ROUTES, internalKeyOwner, internalRouteAllows } from "@graffiticode/common/installation-auth";

// Constant-time equality for keys of any length: compare digests, which are always 32 bytes, so neither the
// length nor the first differing byte of a wrong key shows in the timing.
const digest = value => createHash("sha256").update(String(value)).digest();
const sameKey = (given, expected) => timingSafeEqual(digest(given), digest(expected));

const INVALID_KEY = "Invalid internal API key";

/**
 * Internal-key authorization, by route (I5; docs/installation-boundary-plan.md, I-5).
 *
 * Each internal route names its id in common's INTERNAL_ROUTES. A request's X-Internal-API-Key is matched
 * against every installation's current and previous keys (internalKeyOwner, constant time, every key
 * compared), and the owner must be allowed the route (internalRouteAllows): the legacy OAuth routers, the
 * migration routes and the cleanup fallback are Graffiticode's only; linked-emails and authenticate-exists
 * reach an installation only when its registry entry grants them. A key that is valid but not allowed is
 * refused exactly as a wrong one is (403, "Invalid internal API key"), so a route doesn't tell another
 * installation's key from a bad one.
 *
 * Without a registry (installations null), the one installation is Graffiticode, with INTERNAL_API_KEY and
 * INTERNAL_API_KEY_PREVIOUS read from the environment on each request, as before:
 *
 * Rotation (2026-10-24): INTERNAL_API_KEY_PREVIOUS, when set, is accepted too, so the key can be rotated
 * without an outage: auth first holds the new key as current and the old one as previous, the senders
 * (console, app, mcp-service) move to the new key, then auth drops the previous one and the old key is
 * refused. An unset current key still fails closed (500); an unset or empty previous key is ignored.
 * With a registry, rotation is the entry's internalKeyPrevious (decision B).
 *
 * @param {{ installations?: { registry: any, credentials: any } | null, env?: Record<string, string | undefined> }} [options]
 */
export const buildInternalAuth = ({ installations = null, env = process.env } = {}) => {
  // The presented key's owner, or null. Legacy: Graffiticode's when it matches the environment's keys;
  // `undefined` when INTERNAL_API_KEY isn't configured.
  const ownerOf = presented => {
    if (installations) return presented ? internalKeyOwner(installations.credentials, presented) : null;
    const expectedKey = env.INTERNAL_API_KEY;
    if (!expectedKey) return undefined;
    const accepted = [expectedKey, env.INTERNAL_API_KEY_PREVIOUS].filter(Boolean);
    // Every accepted key is compared, not just until the first match, so which one matched doesn't show either.
    return presented && accepted.map(key => sameKey(presented, key)).includes(true) ? GRAFFITICODE : null;
  };
  const allows = (route, owner) =>
    installations ? internalRouteAllows(installations.registry, route, owner) : owner === GRAFFITICODE;

  const requireInternalRoute = route => {
    if (!Object.prototype.hasOwnProperty.call(INTERNAL_ROUTES, route)) throw new Error(`unknown internal route ${route}`);
    return (req, res, next) => {
      const owner = ownerOf(req.headers["x-internal-api-key"]);
      if (owner === undefined) {
        console.error("INTERNAL_API_KEY not configured");
        return res.status(500).json({
          status: "error",
          error: { message: "Internal API key not configured" },
        });
      }
      if (!owner || !allows(route, owner)) throw new UnauthorizedError(INVALID_KEY);
      req.internalInstallation = owner;
      next();
    };
  };

  /**
   * The refresh-token cleanup's own key (2026-10-21). The scheduled cleanup job holds only this
   * one, which no other route accepts, so it can't reach auth's other internal routes
   * (linked-emails internal/sign-in, oauth-clients, oauth-tokens). A request carrying
   * X-Cleanup-API-Key is judged by that header alone (an invalid one fails even beside a valid
   * internal key); one without it falls back to the internal key, Graffiticode's only (decision C).
   */
  const cleanupFallback = requireInternalRoute("refresh-tokens-cleanup");
  const requireCleanupAuth = (req, res, next) => {
    const apiKey = req.headers["x-cleanup-api-key"];
    if (apiKey === undefined) return cleanupFallback(req, res, next);
    const expectedKey = env.CLEANUP_API_KEY;
    if (!expectedKey) {
      console.error("CLEANUP_API_KEY not configured");
      return res.status(500).json({
        status: "error",
        error: { message: "Cleanup API key not configured" },
      });
    }
    const given = Buffer.from(String(apiKey));
    const expected = Buffer.from(expectedKey);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new UnauthorizedError("Invalid cleanup API key");
    }
    next();
  };

  return { requireInternalRoute, requireCleanupAuth };
};

// The routers' default when built without deps.internalAuth (their own specs): no registry, the
// environment read on each request, as before I5.
export const defaultInternalAuth = buildInternalAuth();

/**
 * The OAuth-store migration's operator key (installations plan, P5). The fence and
 * the seal (routes/oauth-migration.js) are one-way, operator-only steps: on top of
 * the internal key, they need X-Migration-Operator-Key matching
 * OAUTH_MIGRATION_OPERATOR_KEY, which no calling service holds (only auth, to verify it). Unset: refused (500), so
 * neither can happen by accident.
 */
export const requireMigrationOperatorAuth = (req, res, next) => {
  const expectedKey = process.env.OAUTH_MIGRATION_OPERATOR_KEY;
  if (!expectedKey) {
    console.error("OAUTH_MIGRATION_OPERATOR_KEY not configured");
    return res.status(500).json({
      status: "error",
      error: { message: "Migration operator key not configured" },
    });
  }
  const apiKey = req.headers["x-migration-operator-key"];
  if (!apiKey || !sameKey(apiKey, expectedKey)) {
    throw new UnauthorizedError("Invalid migration operator key");
  }
  next();
};

/**
 * Answers a write the migration fence refused (storage/oauth-migration.js) as the
 * contract states: 409 { error: "migration_fenced" }. Mounted after the routes of
 * every router whose writes the fence covers.
 */
export const fencedWriteHandler = (err, req, res, next) => {
  if (err?.name !== "MigrationFencedError") return next(err);
  res.status(409).json({ status: "error", error: "migration_fenced", message: err.message });
};
