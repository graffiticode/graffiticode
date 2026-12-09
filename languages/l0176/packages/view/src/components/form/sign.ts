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
// its identity and forwards it to /preview/sign. Otherwise, as before.
//
// The api answers `{ request }` (the signed request, which has no `type`; the
// Form renders `{ type: activity.type, request }`), `{ signing: { unsigned,
// message } }` when it can't be signed, or a 4xx (429 when the per-client
// limit is reached).
import type { CompileError } from "@graffiticode/l0000-view";
import { getApiUrl } from "../../api-url";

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
  const accessToken = params.get("access_token") || undefined;
  return { url: `${url.origin}${ATTESTED_SIGN_PATH}`, ...(accessToken ? { accessToken } : {}) };
}

const pageSearch = (): string => (typeof window !== "undefined" ? window.location.search : "");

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
): Promise<SignResult> {
  let resp: any;
  let out: any = null;
  try {
    resp = await fetch(relay ? relay.url : getSignUrl(apiUrl), {
      method: "POST",
      // The user's token only to the host's relay; to the api, as before, none.
      headers: relay?.accessToken ? { "Content-Type": "application/json", Authorization: relay.accessToken } : { "Content-Type": "application/json" },
      // Only the activity: never a request or signing note it arrived with,
      // and no connection.
      body: JSON.stringify({ activity: { type: activity.type, data: activity.data } }),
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
