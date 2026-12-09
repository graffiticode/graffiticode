// SPDX-License-Identifier: MIT
// Client for the Graffiticode data/compile API. Uses the platform API host derived from
// the page's location (local console in dev, api.graffiticode.org in prod).

function getApiUrl(): string {
  const host = window.document.location.host;
  return host.indexOf("localhost") === 0
    ? "http://localhost:3100"
    : "https://api.graffiticode.org";
}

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

// Where a view through a connection loads its data when its host opened it
// through the host's own attesting relay (installation boundary I4). A view
// through a connection reads the user's stored result through Policy, which a
// strict api grants only to a request carrying a frontend server's identity;
// a browser has none. The host (the console) then opens the view through
// itself, and the api's /form names the host's relay as `?url=`:
// `<host>/api/view/data?id=…&connection=…`. The relay reads the api's /data
// with the host's identity; this page sends it what it sends the api, the
// user's token as Authorization included, and no service token ever reaches
// the browser.
//
// Fetched only when it is exactly that: the relay path, on the `?origin=` host
// the View already trusts with its form state (postMessage), for this id and
// this connection, over https (http only on localhost). Anything else is the
// api's /data, as before.
export const ATTESTED_RELAY_PATH = "/api/view/data";

export interface DataLoadSource extends DataGenerations {
  /** The relay's data endpoint, when the view is loaded through one; otherwise the api's /data. */
  endpoint?: string;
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
    if (!connection || url.searchParams.get("connection") !== connection || !origin) return {};
    let host: URL;
    try {
      host = new URL(origin);
    } catch {
      return {};
    }
    if (url.origin !== host.origin) return {};
    if (url.protocol !== "https:" && !(url.protocol === "http:" && localHost(url.hostname))) return {};
    out.endpoint = `${url.origin}${ATTESTED_RELAY_PATH}`;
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
  id: string;
  connection?: string;
  publication?: string;
} & DataLoadSource) => (await getApiDataLoad(args)).payload;

export const getApiDataLoad = async ({
  accessToken,
  id,
  connection,
  publication,
  generation,
  generations,
  endpoint,
}: {
  accessToken?: string;
  id: string;
  connection?: string;
  publication?: string;
} & DataLoadSource) => {
  const query = new URLSearchParams({ id });
  if (connection) query.set("connection", connection);
  if (publication) query.set("publication", publication);
  if (generation) query.set("generation", generation);
  if (generations) query.set("generations", generations);
  // A relay serves only views through a connection (dataSourceFor).
  const base = endpoint && connection ? endpoint : `${getApiUrl()}/data`;
  const resp = await fetch(`${base}?${query}`, {
    headers: { Authorization: accessToken || "" },
  });
  const { status, error, data, refreshAt } = await resp.json();
  if (status !== "success") {
    throw new Error(`failed to get data ${id}: ${error?.message}`);
  }
  const deadline = typeof refreshAt === "string" ? Date.parse(refreshAt) : NaN;
  return new DataLoad(data, Number.isFinite(deadline) ? deadline : undefined);
};

// `generation` is L0158's requested generation from the data URL: recompiles
// stay in the namespace the initial load read (B4).
export const postApiCompile = async ({
  accessToken,
  id,
  data,
  generation,
}: {
  accessToken?: string;
  id: string;
  data: any;
  generation?: string;
}) => {
  const resp = await fetch(`${getApiUrl()}/compile`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      authorization: accessToken || "",
      "x-graffiticode-storage-type": "persistent",
    },
    body: JSON.stringify(generation ? { id, data, generation } : { id, data }),
  });
  const out = await resp.json();
  if (out.status !== "success") {
    throw new Error(`failed to post compile ${id}: ${out.error?.message}`);
  }
  return out.data;
};
