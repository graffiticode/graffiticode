// I3p (docs/installation-boundary-plan.md): the installation a system
// preview is for, carried to Policy through the language server, signed.
//
// The contract:
//
//   1. The api asks Policy, as the gateway, for a preview context:
//      POST /v1/preview-contexts { lang }, under the request's attestation
//      (installation.js: X-Graffiticode-Installation for another
//      installation, none for Graffiticode). Policy signs what it was told:
//      a gc-preview-context+jwt, audience Policy, 60 s, claims { lang, ins? }.
//   2. The api sends it to the language (L0176) on its compiles, in
//      X-Graffiticode-Preview-Context, beside its gateway identity
//      (caller-identity.js, urn:graffiticode:0176).
//   3. The language server reads the header only from a verified gateway's
//      compile permitted a system session, never from the body, and forwards
//      it, unread, with POST /v1/preview-session, in the same header.
//   4. Policy verifies it (signature, typ, audience, expiry, language) and
//      takes the installation from it, from nothing else. Only Graffiticode
//      has a system connection: any other installation is refused
//      `no-system-connection`. A preview with no context is Graffiticode's
//      only while INSTALLATION_IDENTITY_LENIENT lasts (`preview-context-missing`
//      after); a pinned L0176 that doesn't forward it is read that way.
//
// It names no user, connection or invocation: only what the gateway attests
// for every request of an installation. So one per installation and
// language is reused by every compile for half its life.
import { budgetedPolicyRequest } from "./deadline.js";
import { buildPolicyRequest } from "@graffiticode/policy/client";
import { GRAFFITICODE } from "@graffiticode/common/installations";
import { currentInstallation, identityRefused } from "./installation.js";
import { normalizeLang } from "./admission.js";

export const PREVIEW_CONTEXT_HEADER = "X-Graffiticode-Preview-Context";

// The languages with system-preview functions (common/protected-registry):
// Policy issues no context for another.
export const PREVIEW_CONTEXT_LANGS = Object.freeze(["0176"]);

// Reused for this long of its 60 s: whatever a compile still has to do with
// it (L0176 asks Policy at most once per compile) fits in the other half.
const REUSE_MS = 30 * 1000;

const decodeExp = token => {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
    return Number.isFinite(payload?.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
};

// `async lang => token | null`. Null when there is no request (the sweep, a
// worker), no Policy, a language without system previews, or Policy didn't
// answer with one: the caller decides what a compile without one may do.
export const buildPreviewContexts = ({ policyUrl, idToken = undefined, fetch: doFetch = undefined, now = () => Date.now(), langs = PREVIEW_CONTEXT_LANGS, log = line => console.log(line) }) => {
  if (!policyUrl) return async () => null;
  const request = budgetedPolicyRequest(buildPolicyRequest, { policyUrl, idToken, fetch: doFetch });
  const cache = new Map();
  return async lang => {
    const l = normalizeLang(lang);
    if (!langs.includes(l)) return null;
    const found = currentInstallation();
    // Identity first, before the cache: a strict request with no identity
    // gets nothing, not even a context another request primed (review of
    // #572).
    if (!found || identityRefused(found)) return null;
    const key = `${found.installation}:${l}`;
    const held = cache.get(key);
    if (held && held.until > now()) return held.token;
    try {
      const { ok, status, body } = await request("POST", "/v1/preview-contexts", { body: { lang: l } });
      const token = body?.data?.previewContext;
      if (!ok || typeof token !== "string" || !token) throw new Error(`policy answered ${status}`);
      const exp = decodeExp(token);
      cache.set(key, { token, until: Math.min(now() + REUSE_MS, exp === null ? 0 : exp - REUSE_MS) });
      return token;
    } catch (e) {
      log(`ERROR preview context for L${l} not obtained: ${e?.message}`);
      return null;
    }
  };
};

// Whether a compile may go to the language as the gateway without a
// preview context: only Graffiticode's, which Policy then reads as
// Graffiticode's while lenient and refuses after. Another installation's goes
// without the gateway identity, so the language opens no system session for
// it at all: it can never be signed as Graffiticode's.
// A strict request with no identity goes without it too: it may not act as
// the gateway at all, so it is never signed on Graffiticode's connection.
export const mayGoWithoutContext = () => !identityRefused() && (currentInstallation()?.installation ?? GRAFFITICODE) === GRAFFITICODE;
