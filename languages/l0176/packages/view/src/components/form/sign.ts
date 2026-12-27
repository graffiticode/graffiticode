// SPDX-License-Identifier: MIT
// Signs an activity the Form has resolved, through the Graffiticode api's
// stateless `POST /preview/sign { activity }` (plan system-preview-rate-limit).
//
// The api compiles L0176's fixed `init data {}` program with the activity
// inline, as the api, with no connection, so L0176 signs it under the system
// preview session (Broker, for l0176.graffiticode.org, the domain Learnosity
// checks against the page). It stores nothing: not a task, not a compile.
//
// Never L0176's own `/compile`: L0176 signs a no-connection compile only for
// a verified api identity (gateway-only), so a direct one comes back unsigned.
// Never the api's `/compile` either: that stores the posted data as a task,
// public for an anonymous caller, which would publish an activity resolved
// from a private connection artifact.
//
// Installation boundary I4/I6: a strict api signs a preview under the system
// session only for a request carrying a frontend server's identity, and a
// browser has none: signed directly, the preview comes back unsigned. When
// the host (the console, the app) opened this view through its attesting
// relay, the Form signs through the host instead (`signRelayFor`): POST
// <host>/api/view/sign, the same body, with the user's token as
// Authorization (the api never forwards it to L0176; its per-client signing
// limit keys the user on it rather than the host's address). The host adds
// its identity and forwards it to /preview/sign.
//
// A page handed its item by the embedding page (`/form?source=parent`, the MCP
// widget's frame, parent-fed.tsx) holds no credential and has no relay URL, so
// it signs through its parent instead (`parentSignerFor`): `preview-sign {
// nonce, activity }` to window.parent at exactly the page's `?origin=`, and
// only the matching `preview-signed { nonce, result: { status, body } }` from
// that window and origin counts. The widget calls its server's app-only
// `sign_preview` tool, which signs it as the hosts' relays do, statelessly,
// with the server's identity. With no usable answer (an older widget, no tool
// bridge, a timeout), the Form signs at the api as before: a strict api then
// answers unsigned, so the fallback grants nothing. Otherwise, as before.
//
// Under `?auth=parent` (G phase 3), the page's credential is its preview grant
// from the framing host (`pageParentGrant` from @graffiticode/l0000-view, the
// same handshake the View's loads use): the Form signs with it in the
// Graffiticode-Preview-Grant header, and nothing else, to the host's relay or
// to the api's /preview/sign, which keys the per-client limit on the grant's
// user. `?access_token=` is then ignored. A 401 is asked again once.
//
// The api answers `{ request }` (the signed request, which has no `type`; the
// Form renders `{ type: activity.type, request }`), `{ signing: { unsigned,
// message } }` when it can't be signed, or a 4xx (429 when the per-client
// limit is reached).
import { fetchWithParentGrant, pageParentGrant, type CompileError, type ParentGrant } from "@graffiticode/l0000-view";
import { getApiUrl } from "../../api-url";
import { previewTargetOrigin } from "./preview-status";

export const UNSIGNED_MESSAGE = "This preview couldn't be signed.";

/** The system signing limits are reached: Policy's `rate-limited`, Broker's `session-exhausted`, or the api's 429. */
export const BUSY_MESSAGE = "Previews are busy right now; try again in a moment.";
const BUSY_REASONS = new Set(["rate-limited", "session-exhausted"]);

/** The api's signing endpoint: the api host the View loads data from. */
export const getSignUrl = (apiUrl: string = getApiUrl()): string => `${apiUrl}/preview/sign`;

export const ATTESTED_SIGN_PATH = "/api/view/sign";
const ATTESTED_DATA_PATH = "/api/view/data";

/** Where the Form signs when its view was opened through the host's attesting relay. */
export interface SignRelay {
  url: string;
  accessToken?: string;
}

const localHost = (hostname: string) => hostname === "localhost" || hostname === "127.0.0.1";

/**
 * The host's attesting relay, from this page's URL, under the View's own trust rule
 * (l0000-view >= 0.6.1 lib/api.ts dataSourceFor): `?url=` is `<?origin=>/api/view/data`
 * for this page's `?id=` and its `?connection=` (or none, without one), over https (http
 * only on localhost). `?origin=` is the host the View already trusts with its form state.
 * Anything else: null, and the Form signs at the api as before.
 */
export function signRelayFor(search: string): SignRelay | null {
  const params = new URLSearchParams(search);
  const raw = params.get("url");
  const origin = params.get("origin");
  const id = params.get("id");
  if (!raw || !origin || !id) return null;
  let url: URL;
  let host: URL;
  try {
    url = new URL(raw);
    host = new URL(origin);
  } catch {
    return null;
  }
  if (url.pathname !== ATTESTED_DATA_PATH || url.origin !== host.origin) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && localHost(url.hostname))) return null;
  if (url.searchParams.get("id") !== id) return null;
  if ((url.searchParams.get("connection") ?? null) !== (params.get("connection") || null)) return null;
  // Under `?auth=parent` the page has a preview grant instead (signGrantFor).
  const accessToken = params.get("auth") === "parent" ? undefined : params.get("access_token") || undefined;
  return { url: `${url.origin}${ATTESTED_SIGN_PATH}`, ...(accessToken ? { accessToken } : {}) };
}

/** The page's preview grant under `?auth=parent` at an exact `?origin=`; otherwise none. */
export function signGrantFor(search: string): ParentGrant | undefined {
  const params = new URLSearchParams(search);
  return params.get("auth") === "parent" ? pageParentGrant(params.get("origin")) : undefined;
}

const pageSearch = (): string => (typeof window !== "undefined" ? window.location.search : "");

/** Where the Form signs when the embedding page handed it the item: that page, by postMessage. */
export interface ParentSigner {
  origin: string;
  target: { postMessage: (message: unknown, targetOrigin: string) => void };
  timeoutMs?: number;
}

/** How long the embedding page gets to answer a signing request before the Form signs at the api. */
export const PARENT_SIGN_TIMEOUT_MS = 15_000;

/**
 * The embedding page, when this page was handed its item (`?source=parent`) by a parent
 * window at a well-formed `?origin=` (the origin it already reports to; preview-status.ts).
 * Anything else: null.
 */
export function parentSignerFor(search: string, win: Window | undefined = typeof window !== "undefined" ? window : undefined): ParentSigner | null {
  if (!win || new URLSearchParams(search).get("source") !== "parent") return null;
  const origin = previewTargetOrigin(search);
  if (!origin || win.parent === win) return null;
  return { origin, target: win.parent };
}

const newNonce = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** The embedding page's answer `{ status, body }`, or null when it gave none usable. */
function signThroughParent(signer: ParentSigner, activity: { type: string; data: any }): Promise<{ status: number; body: any } | null> {
  return new Promise((resolve) => {
    const nonce = newNonce();
    const onMessage = (event: MessageEvent) => {
      if (event.source !== (signer.target as unknown) || event.origin !== signer.origin) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.type !== "preview-signed" || msg.nonce !== nonce) return;
      const status = typeof msg.result?.status === "number" ? msg.result.status : 0;
      finish(status > 0 ? { status, body: msg.result?.body ?? null } : null);
    };
    const timer = setTimeout(() => finish(null), signer.timeoutMs ?? PARENT_SIGN_TIMEOUT_MS);
    function finish(answer: { status: number; body: any } | null) {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(answer);
    }
    window.addEventListener("message", onMessage);
    signer.target.postMessage({ type: "preview-sign", nonce, activity: { type: activity.type, data: activity.data } }, signer.origin);
  });
}

export interface SignResult {
  request?: any;
  message?: string;
  errors?: CompileError[];
}

const isPlainObject = (v: any): boolean => v !== null && typeof v === "object" && !Array.isArray(v);

const detail = (error: any): string => String(error?.message ?? error);

export async function signActivity(
  activity: { type: string; data: any },
  apiUrl: string = getApiUrl(),
  relay: SignRelay | null = signRelayFor(pageSearch()),
  parent: ParentSigner | null = relay ? null : parentSignerFor(pageSearch()),
  previewGrant: ParentGrant | undefined = signGrantFor(pageSearch()),
): Promise<SignResult> {
  const parentAuth = new URLSearchParams(pageSearch()).get("auth") === "parent";
  if (parentAuth && !previewGrant) return { message: UNSIGNED_MESSAGE };

  let resp: any;
  let out: any = null;
  if (!previewGrant && !relay && parent) {
    const answer = await signThroughParent(parent, activity);
    if (answer) {
      return interpretSignAnswer({ status: answer.status, ok: answer.status >= 200 && answer.status < 300 }, answer.body);
    }
  }
  const url = relay ? relay.url : getSignUrl(apiUrl);
  // Only the activity: never a request or signing note it arrived with,
  // and no connection.
  const body = JSON.stringify({ activity: { type: activity.type, data: activity.data } });
  try {
    resp = previewGrant
      ? // The page's grant, in its own header, to the relay or the api alike.
        // Only to the host's own origin or the api, never through a redirect.
        await fetchWithParentGrant(previewGrant, url, { method: "POST", headers: { "Content-Type": "application/json" }, body })
      : await fetch(url, {
          method: "POST",
          // The user's token only to the host's relay; to the api, as before, none.
          headers: relay?.accessToken ? { "Content-Type": "application/json", Authorization: relay.accessToken } : { "Content-Type": "application/json" },
          body,
        });
  } catch (e: any) {
    return { message: `${UNSIGNED_MESSAGE} (${detail(e)})` };
  }
  if (resp?.status === 429) {
    return { message: BUSY_MESSAGE };
  }
  try {
    out = await resp.json();
  } catch {
    // An unreadable body is handled below as "couldn't be signed".
  }
  return interpretSignAnswer(resp, out);
}

/** The api's answer (`resp`'s status, its JSON body `out`), as the Form renders it. */
function interpretSignAnswer(resp: { status?: number; ok?: boolean } | undefined, out: any): SignResult {
  if (resp?.status === 429) {
    return { message: BUSY_MESSAGE };
  }
  // The platform's `{ status: "success", data }` envelope, if the api uses it.
  if (out?.status === "success" && isPlainObject(out.data)) {
    out = out.data;
  }
  if (Array.isArray(out?.errors) && out.errors.length > 0) {
    return {
      errors: out.errors.map((e: any) => (typeof e === "string" ? { message: e } : { ...e, message: detail(e) })),
    };
  }
  const reason = out?.signing?.unsigned ?? out?.error?.reason;
  if (typeof reason === "string" && BUSY_REASONS.has(reason)) {
    return { message: BUSY_MESSAGE };
  }
  if (resp?.ok === false) {
    return { message: out?.error ? `${UNSIGNED_MESSAGE} (${detail(out.error)})` : `${UNSIGNED_MESSAGE} (${resp.status})` };
  }
  if (isPlainObject(out?.request)) {
    return { request: out.request };
  }
  // Unsigned, with or without a reason.
  const message = typeof out?.signing?.message === "string" && out.signing.message ? out.signing.message : UNSIGNED_MESSAGE;
  return { message };
}
