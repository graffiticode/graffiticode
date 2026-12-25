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
//
// `?origin=` only selects a host; it never makes one trusted. The View asks
// only a host on the configured list (PREVIEW_GRANT_HOSTS: the console and the
// app; a localhost host only when the View itself is served from localhost, in
// development); any other origin, however exact, gets no ask and the item
// loads as a public one. A grant is sent only to that host's own origin (its
// relays) or the api the View derives from its own location, never anywhere
// else a URL names, and never through a redirect (`redirect: "error"`: the
// browser strips Authorization on a cross-origin redirect, but not a custom
// header).

import { getApiUrl } from "./api-url";

export const PREVIEW_GRANT_HEADER = "Graffiticode-Preview-Grant";
/** The hosts that may hand a View its grant: those that frame Views with `?auth=parent` (G phase 4). */
export const PREVIEW_GRANT_HOSTS: readonly string[] = Object.freeze([
  "https://console.graffiticode.org",
  "https://app.graffiticode.org",
]);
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
  constructor(readonly reason: "no-grant" | "timeout" | "disposed" | "destination") {
    super(`no preview grant from the host (${reason})`);
  }
}

export interface ParentGrant {
  /** The host it is asked of; a grant goes only to this origin or the api. */
  readonly origin: string;
  /** Whether `url` is somewhere this grant may be sent. */
  sendsTo(url: string): boolean;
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

/**
 * `origin`, exact, when it is a host that may hand over a grant (PREVIEW_GRANT_HOSTS, or a
 * localhost origin when the View's own page is on localhost); otherwise undefined.
 */
export function grantHost(
  origin: string | undefined | null,
  {
    hosts = PREVIEW_GRANT_HOSTS,
    pageHostname = window.location.hostname,
  }: { hosts?: readonly string[]; pageHostname?: string } = {},
): string | undefined {
  const exact = exactOrigin(origin);
  if (!exact) return undefined;
  if (hosts.includes(exact)) return exact;
  return localHost(pageHostname) && localHost(new URL(exact).hostname) ? exact : undefined;
}

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

export function createParentGrant({
  targetOrigin,
  parent = window.parent,
  self = window,
  now = Date.now,
  timeoutMs = ANSWER_TIMEOUT_MS,
  hosts = PREVIEW_GRANT_HOSTS,
  pageHostname = window.location.hostname,
  apiOrigin = originOf(getApiUrl()),
}: {
  targetOrigin: string;
  parent?: Target & object;
  self?: Listener;
  now?: () => number;
  timeoutMs?: number;
  hosts?: readonly string[];
  pageHostname?: string;
  apiOrigin?: string;
}): ParentGrant {
  const origin = grantHost(targetOrigin, { hosts, pageHostname });
  if (!origin) throw new Error("a parent grant needs a configured host origin");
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
    origin,
    sendsTo: (url) => {
      const to = originOf(url);
      return to !== undefined && (to === origin || to === apiOrigin);
    },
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
// long as the page. Only for a configured host (grantHost); a later call naming another origin
// gets none.
let pageGrant: { origin: string; grants: ParentGrant } | undefined;
export function pageParentGrant(targetOrigin: string | undefined | null): ParentGrant | undefined {
  const origin = grantHost(targetOrigin);
  if (!origin) return undefined;
  if (pageGrant) return pageGrant.origin === origin ? pageGrant.grants : undefined;
  pageGrant = { origin, grants: createParentGrant({ targetOrigin: origin }) };
  return pageGrant.grants;
}

/**
 * `fetch(url, init)` with the grant in its own header and nothing else credential-bearing,
 * asked for again once if it comes back 401 (the grant expired, or the host's sign-in changed).
 * Only to the grant's host or the api (anything else is refused before a grant is asked for),
 * and never through a redirect.
 */
export async function fetchWithParentGrant(
  grants: ParentGrant,
  url: string,
  init: Omit<RequestInit, "headers" | "redirect"> & { headers?: Record<string, string> } = {},
  fetchFn: typeof fetch = (...args) => fetch(...args),
): Promise<Response> {
  if (!grants.sendsTo(url)) throw new PreviewGrantUnavailable("destination");
  const headers = Object.fromEntries(
    Object.entries(init.headers ?? {}).filter(
      ([name]) => !/^(authorization|graffiticode-preview-grant)$/i.test(name),
    ),
  );
  const send = (grant: string) =>
    fetchFn(url, {
      ...init,
      headers: { ...headers, [PREVIEW_GRANT_HEADER]: grant },
      redirect: "error",
    });
  const grant = await grants.get();
  const res = await send(grant);
  if (res.status !== 401) return res;
  return await send(await grants.renewAfter(grant));
}
