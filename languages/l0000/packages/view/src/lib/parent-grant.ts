// SPDX-License-Identifier: MIT
// A form page's preview grant, from the page that framed it (G phase 3).
//
// A host that frames a View opened with `?auth=parent` (the URL the api's GET
// /form/target answers, with no credential in it) keeps the user's grant for
// the frame and hands it over by postMessage when the View asks:
//
//   View → parent   { type: "auth-request", v: 1 }                     posted to `?origin=` only
//   parent → View   { type: "auth", v: 1, grant, expiresAt }           a grant for this frame
//   parent → View   { type: "auth", v: 1, grant: null }                none: signed out, refused
//
// An answer counts only from `window.parent` and only at `?origin=`, the host
// the View already posts its form state to; anything else is ignored. The
// grant stays in memory and travels only in the `Graffiticode-Preview-Grant`
// request header (never a URL, never `Authorization`, which the api refuses
// beside it). It is asked for again a minute before `expiresAt`, and after a
// request it was sent with comes back 401; concurrent requests share one ask.
// The host renews it from GET /form/target with the user's own token, so a
// grant read from the frame can't renew itself.

export const PREVIEW_GRANT_HEADER = "Graffiticode-Preview-Grant";
export const AUTH_REQUEST = "auth-request";
export const AUTH_ANSWER = "auth";
/** Asked for again this long before its `expiresAt`. */
export const RENEW_BEFORE_MS = 60_000;
/** How long the View waits for its host to answer an ask. */
export const ANSWER_TIMEOUT_MS = 10_000;
// A compact JWS (what Policy mints), bounded: nothing else is ever put in a header.
const GRANT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_GRANT_LENGTH = 8192;

export class PreviewGrantUnavailable extends Error {
  constructor(readonly reason: "no-grant" | "timeout" | "disposed") {
    super(`no preview grant from the host (${reason})`);
  }
}

export interface ParentGrant {
  /** The current grant, asking the host for one if there's none or it's about to expire. */
  get(): Promise<string>;
  /** After `stale` was refused (401): a newer grant, asking the host unless it already sent one. */
  renewAfter(stale: string): Promise<string>;
  /** Stop listening; pending asks fail. */
  dispose(): void;
}

interface Target {
  postMessage(message: unknown, targetOrigin: string): void;
}
interface Listener {
  addEventListener(type: "message", fn: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", fn: (event: MessageEvent) => void): void;
}

const localHost = (hostname: string) => hostname === "localhost" || hostname === "127.0.0.1";

/** `origin` exactly as an origin: https, or http on localhost. Anything else (`*`, a path, `null`) isn't one. */
export function exactOrigin(origin: string | undefined | null): string | undefined {
  if (!origin) return undefined;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return undefined;
  }
  if (url.origin !== origin) return undefined;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && localHost(url.hostname)))
    return undefined;
  return url.origin;
}

export function createParentGrant({
  targetOrigin,
  parent = window.parent,
  self = window,
  now = Date.now,
  timeoutMs = ANSWER_TIMEOUT_MS,
}: {
  targetOrigin: string;
  parent?: Target & object;
  self?: Listener;
  now?: () => number;
  timeoutMs?: number;
}): ParentGrant {
  const origin = exactOrigin(targetOrigin);
  if (!origin) throw new Error("a parent grant needs an exact https origin");
  let current: { grant: string; expiresAt?: number } | null = null;
  let pending: {
    promise: Promise<string>;
    resolve: (g: string) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let disposed = false;

  const settle = (outcome: { grant: string } | { error: PreviewGrantUnavailable }) => {
    if (!pending) return;
    const p = pending;
    pending = null;
    clearTimeout(p.timer);
    if ("grant" in outcome) p.resolve(outcome.grant);
    else p.reject(outcome.error);
  };

  const onMessage = (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== origin) return;
    const message = event.data;
    if (!message || typeof message !== "object" || message.type !== AUTH_ANSWER) return;
    if (message.grant === null) {
      current = null;
      settle({ error: new PreviewGrantUnavailable("no-grant") });
      return;
    }
    const grant = message.grant;
    if (typeof grant !== "string" || grant.length > MAX_GRANT_LENGTH || !GRANT_SHAPE.test(grant))
      return;
    const expiresAt = typeof message.expiresAt === "string" ? Date.parse(message.expiresAt) : NaN;
    current = { grant, ...(Number.isFinite(expiresAt) ? { expiresAt } : {}) };
    settle({ grant });
  };
  self.addEventListener("message", onMessage);

  const ask = (): Promise<string> => {
    if (disposed) return Promise.reject(new PreviewGrantUnavailable("disposed"));
    if (pending) return pending.promise;
    let resolve!: (g: string) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const timer = setTimeout(
      () => settle({ error: new PreviewGrantUnavailable("timeout") }),
      timeoutMs,
    );
    pending = { promise, resolve, reject, timer };
    parent.postMessage({ type: AUTH_REQUEST, v: 1 }, origin);
    return promise;
  };

  const fresh = () =>
    current && (current.expiresAt === undefined || now() < current.expiresAt - RENEW_BEFORE_MS);

  return {
    get: () => (fresh() ? Promise.resolve(current!.grant) : ask()),
    renewAfter: (stale) => {
      // The host already sent a newer one (another request's ask): use it.
      if (current && current.grant !== stale && fresh()) return Promise.resolve(current.grant);
      // The refused grant is never sent again.
      if (current?.grant === stale) current = null;
      return ask();
    },
    dispose: () => {
      disposed = true;
      self.removeEventListener("message", onMessage);
      settle({ error: new PreviewGrantUnavailable("disposed") });
    },
  };
}

// The page's one handshake, shared by everything on it that sends a request (the View's
// loads and recompiles, L0176's signer), so they share one ask and one renewal. It lives as
// long as the page. Only for an exact origin; a later call naming another origin gets none.
let pageGrant: { origin: string; grants: ParentGrant } | undefined;
export function pageParentGrant(targetOrigin: string | undefined | null): ParentGrant | undefined {
  const origin = exactOrigin(targetOrigin);
  if (!origin) return undefined;
  if (pageGrant) return pageGrant.origin === origin ? pageGrant.grants : undefined;
  pageGrant = { origin, grants: createParentGrant({ targetOrigin: origin }) };
  return pageGrant.grants;
}

/**
 * A request sent with the grant in its own header, asked for again once if it
 * comes back 401 (the grant expired, or the host's sign-in changed).
 */
export async function withParentGrant(
  grants: ParentGrant,
  send: (headers: Record<string, string>) => Promise<Response>,
): Promise<Response> {
  const grant = await grants.get();
  const res = await send({ [PREVIEW_GRANT_HEADER]: grant });
  if (res.status !== 401) return res;
  const renewed = await grants.renewAfter(grant);
  return await send({ [PREVIEW_GRANT_HEADER]: renewed });
}
