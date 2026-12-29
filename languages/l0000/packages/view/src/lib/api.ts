// SPDX-License-Identifier: MIT
// Client for the Graffiticode data/compile API. Uses the platform API host derived from
// the page's location (local console in dev, api.graffiticode.org in prod).
import { getApiUrl } from "./api-url";
import { fetchWithParentGrant, type ParentGrant } from "./parent-grant";

// The credential a request carries: a preview grant from the host
// (`?auth=parent`, lib/parent-grant.ts) in its own header and nothing else,
// or the user's token as Authorization (as before; empty for a public item).
// A grant goes only to its host or the api, never through a redirect (fetchWithParentGrant).
const send = (
  { accessToken, previewGrant }: { accessToken?: string; previewGrant?: ParentGrant },
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
) =>
  previewGrant
    ? fetchWithParentGrant(previewGrant, url, init)
    : fetch(url, { ...init, headers: { ...init.headers, Authorization: accessToken || "" } });


// The compile generations named by the data URL the api's /form redirect
// passes as `?url=` (interpreter plan B4): `generation`, L0158's requested
// generation, and `generations`, the switch generations the item's data is
// answered under. They're read only from a /data URL for this same id; no
// other URL is ever fetched. The data load carries them, so its URL (and the
// browser's and the CDN's copy of it) changes whenever they do.
export interface DataGenerations {
  generation?: string;
  generations?: string;
}

export function dataGenerationsFor(search: string, id: string): DataGenerations {
  const { generation, generations } = dataSourceFor(search, id);
  return { ...(generation ? { generation } : {}), ...(generations ? { generations } : {}) };
}

// Where a view loads its data and sends its recompiles when its host opened it
// through the host's own attesting relay (installation boundary I4). A browser
// has no service identity, and a strict api (I6) grants nothing Policy decides
// to a request without one: no read through a connection, and no system
// signature for an L0176 preview, on its first load or on any recompile after
// an edit. The host (the console, the app) then opens the view through
// itself, and the api's /form names the host's relay as `?url=`:
// `<host>/api/view/data?id=…[&connection=…]`. The View loads its data there,
// and posts each recompile to `<host>/api/view/compile`; the host forwards
// both to the api with its own identity. The View sends the relay what it
// sends the api, the user's token as Authorization included, so the user's
// authorization is unchanged and no service token ever reaches the browser.
//
// Trusted only when it is exactly that: the relay path, on the `?origin=` host
// the View already trusts with its form state (postMessage), for this id and
// this view's connection (or none, for a view without one), over https (http
// only on localhost). Anything else is the api, as before.
export const ATTESTED_RELAY_PATH = "/api/view/data";
export const ATTESTED_COMPILE_PATH = "/api/view/compile";

export interface DataLoadSource extends DataGenerations {
  /** The relay's data endpoint, when the view is loaded through one; otherwise the api's /data. */
  endpoint?: string;
  /** The relay's compile endpoint, beside it: recompiles go there too. */
  compileEndpoint?: string;
}

const localHost = (hostname: string) => hostname === "localhost" || hostname === "127.0.0.1";

export function dataSourceFor(
  search: string,
  id: string,
  { connection, origin }: { connection?: string; origin?: string } = {},
): DataLoadSource {
  const raw = new URLSearchParams(search).get("url");
  if (!raw) return {};
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return {};
  }
  if (url.searchParams.get("id") !== id) return {};
  const out: DataLoadSource = {};
  if (url.pathname === ATTESTED_RELAY_PATH) {
    // This view's connection, or none for a view without one.
    if ((url.searchParams.get("connection") ?? undefined) !== (connection || undefined) || !origin) return {};
    let host: URL;
    try {
      host = new URL(origin);
    } catch {
      return {};
    }
    if (url.origin !== host.origin) return {};
    if (url.protocol !== "https:" && !(url.protocol === "http:" && localHost(url.hostname))) return {};
    out.endpoint = `${url.origin}${ATTESTED_RELAY_PATH}`;
    out.compileEndpoint = `${url.origin}${ATTESTED_COMPILE_PATH}`;
  } else if (url.pathname !== "/data") {
    return {};
  }
  const generation = url.searchParams.get("generation");
  const generations = url.searchParams.get("generations");
  if (generation) out.generation = generation;
  if (generations) out.generations = generations;
  return out;
}

// `connection` views the caller's stored result for the item through that
// connection; `publication` views a published item's stored result. Either
// way the gateway serves a stored result and never runs the program.
// What a /data load returned: the payload, and the optional staleness deadline
// (`refreshAt`, epoch ms) the api names when the result expires. A fetcher that
// returns a bare payload instead (an older middleware) has no deadline.
export class DataLoad {
  constructor(
    readonly payload: any,
    readonly refreshAt?: number,
  ) {}
}

export const getApiData = async (args: {
  accessToken?: string;
  previewGrant?: ParentGrant;
  id: string;
  connection?: string;
  publication?: string;
  handle?: string;
} & DataLoadSource) => (await getApiDataLoad(args)).payload;

export const getApiDataLoad = async ({
  accessToken,
  previewGrant,
  id,
  connection,
  publication,
  handle,
  generation,
  generations,
  endpoint,
}: {
  accessToken?: string;
  previewGrant?: ParentGrant;
  id: string;
  connection?: string;
  publication?: string;
  /** An instance's handle (host protocol v3): the api reads the item with its state. */
  handle?: string;
} & DataLoadSource) => {
  const query = new URLSearchParams({ id });
  if (connection) query.set("connection", connection);
  if (publication) query.set("publication", publication);
  if (handle) query.set("handle", handle);
  if (generation) query.set("generation", generation);
  if (generations) query.set("generations", generations);
  // The host's relay when the view was opened through one (dataSourceFor).
  const base = endpoint ?? `${getApiUrl()}/data`;
  const resp = await send({ accessToken, previewGrant }, `${base}?${query}`);
  const { status, error, data, refreshAt } = await resp.json();
  if (status !== "success") {
    throw new Error(`failed to get data ${id}: ${error?.message}`);
  }
  const deadline = typeof refreshAt === "string" ? Date.parse(refreshAt) : NaN;
  return new DataLoad(data, Number.isFinite(deadline) ? deadline : undefined);
};

// `generation` is L0158's requested generation from the data URL: recompiles
// stay in the namespace the initial load read (B4).
// `compileEndpoint` is the host's attesting relay, when the view was opened
// through one (dataSourceFor): same body, same headers, the user's token
// included.
export const postApiCompile = async ({
  accessToken,
  previewGrant,
  id,
  data,
  generation,
  compileEndpoint,
}: {
  accessToken?: string;
  previewGrant?: ParentGrant;
  id: string;
  data: any;
  generation?: string;
  compileEndpoint?: string;
}) => {
  const body = JSON.stringify(generation ? { id, data, generation } : { id, data });
  const resp = await send({ accessToken, previewGrant }, compileEndpoint ?? `${getApiUrl()}/compile`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-graffiticode-storage-type": "persistent" },
    body,
  });
  const out = await resp.json();
  if (out.status !== "success") {
    throw new Error(`failed to post compile ${id}: ${out.error?.message}`);
  }
  return out.data;
};
