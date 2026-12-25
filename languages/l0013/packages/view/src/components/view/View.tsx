// SPDX-License-Identifier: MIT
// L0013's View: a minimal, read-only harness that fetches the snap task's compiled data and
// renders the Form. Unlike the shared @graffiticode/l0000-view View — which renders blank until
// data is renderable — this keeps the Form mounted throughout, so the Form's "Scraping…" counter
// is visible during the data fetch / render. L0013 output is a static image (non-interactive), so
// there's no recompile-on-edit path. On mount we post `onload` to the host so it reveals the iframe
// (instead of holding its own spinner over us) and our loader owns the wait; we post `data-updated`
// once the snap image is ready.
//
// Host protocol v2 (the shared View's contract, @graffiticode/l0000-view 0.6.0, "Host protocol
// v2" in its view.tsx). This View reports its existing lifecycle in that vocabulary, so the
// console's State says what the data is, and nothing more:
//
//   `view-status` `loading`           on mount, when there is an item to load.
//   `view-status` `loaded`            the load was accepted: `editSeq: 0`, the loaded `data` and
//                                     any non-blocking `errors`. Posted once, also for `{}`/`null`.
//   `view-status` `load-diagnostics`  the load carried a blocking diagnostic: `errors`, no data.
//   `view-status` `load-failed`       the request failed (thrown, or an error envelope): `reason`.
//   `data-updated`                    as before, plus `v: 2`, `phase`, `version: 1`, `editSeq: 0`
//                                     and `source: "load"`. It is posted only for a load that
//                                     returned (never before it: L0013 has no empty model to
//                                     report while it scrapes).
//
// Where it loads (installation boundary I4): the shared View's own rule, `dataSourceFor` from
// @graffiticode/l0000-view, so L0013 accepts exactly the relay the shared View accepts. When the
// api's /form names the host's attesting relay as `?url=` (on the `?origin=` host, for this id,
// with no connection, over https), the one load goes there; otherwise it goes to the api's /data,
// as before. Either way it carries `generation`/`generations` when that `?url=` names them.
//
// Its credential (G phase 3): with `?auth=parent` and an exact `?origin=`, the host's preview
// grant, asked for exactly as the shared View asks (`pageParentGrant` from
// @graffiticode/l0000-view): only from window.parent at `?origin=`, sent only in the
// Graffiticode-Preview-Grant header, renewed once after a 401; `?access_token=` is then
// ignored. Otherwise `?access_token=` as Authorization (empty for a public item), as before.
//
// L0013 is read-only: there are no edits, so no `update-result`. Deliberately not adopted from
// the shared View: Retry and the expiry refresh. Each would GET /data again, and for L0013 a load
// can start another scrape; whether to add them is a separate decision.
import { useEffect, useState } from "react";
import {
  dataSourceFor,
  pageParentGrant,
  withParentGrant,
  type FormComponent,
  type CompileError,
  type ParentGrant,
} from "@graffiticode/l0000-view";

// The shared View's blocking rule: only `warning` and `info` don't block, and a diagnostic with no
// severity does. The source of truth is `isBlocking` in graffiticode-app's
// packages/core/src/lib/compile-problems.ts (mirrored as `hasBlocking` in l0000-view).
const NON_BLOCKING_SEVERITIES = ["warning", "info"];
const hasBlocking = (errors: readonly unknown[]): boolean =>
  errors.some((e: any) => !(e && typeof e === "object" && NON_BLOCKING_SEVERITIES.includes(e.severity)));

const reasonOf = (err: unknown) => String((err as { message?: string })?.message ?? err);

function apiUrl(): string {
  const host = window.document.location.host;
  return host.indexOf("localhost") === 0 ? "http://localhost:3100" : "https://api.graffiticode.org";
}

export const View = ({ Form }: { Form: FormComponent }) => {
  const params = new URLSearchParams(window.location.search);
  const id = params.get("id") ?? undefined;
  const origin = params.get("origin") ?? undefined;
  const parentAuth = params.get("auth") === "parent";
  const accessToken = parentAuth ? undefined : (params.get("access_token") ?? undefined);
  // The page's one handshake, as the shared View's (it lives as long as the page).
  const [previewGrant] = useState<ParentGrant | undefined>(() => (parentAuth ? pageParentGrant(origin) : undefined));

  const [data, setData] = useState<any>(undefined);
  const [errors, setErrors] = useState<CompileError[]>([]);

  // Tell the host (the console's iframe viewer) that the form shell has loaded, so it reveals the
  // iframe instead of holding its own spinner over us. The host hides the iframe until it receives
  // either `onload` or `data-updated`; sending `onload` immediately hands the wait to our Form,
  // which shows its "Scraping…" counter until the snap image arrives. No language-specific code is
  // needed on the host — this is the generic "form shell ready" signal.
  useEffect(() => {
    if (!origin) return;
    window.parent.postMessage({ type: "onload" }, origin);
    if (id) window.parent.postMessage({ type: "view-status", v: 2, phase: "loading" }, origin);
  }, [origin]);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    const post = (message: unknown) => {
      if (origin) window.parent.postMessage(message, origin);
    };
    (async () => {
      try {
        // L0013 has no connection, so a relay URL that names one is refused (dataSourceFor).
        const source = dataSourceFor(window.location.search, id, { origin });
        const query = new URLSearchParams({ id });
        if (source.generation) query.set("generation", source.generation);
        if (source.generations) query.set("generations", source.generations);
        const base = source.endpoint ?? `${apiUrl()}/data`;
        const url = `${base}?${query}`;
        const resp = previewGrant
          ? await withParentGrant(previewGrant, (headers) => fetch(url, { headers }))
          : await fetch(url, { headers: { Authorization: accessToken || "" } });
        const env = await resp.json();
        if (cancelled) return;
        if (env.status !== "success") {
          const message = env.error?.message || `Failed to load ${id}.`;
          setErrors([{ message } as CompileError]);
          post({ type: "view-status", v: 2, phase: "load-failed", reason: message });
          return;
        }
        // env.data is the compiled snap output { url, item } (or a nested { data, errors }).
        const out =
          env.data && typeof env.data === "object" && Array.isArray(env.data.errors)
            ? { data: env.data.data, errors: env.data.errors as CompileError[] }
            : { data: env.data, errors: [] as CompileError[] };
        setData(out.data);
        setErrors(out.errors);
        // What is reported: the load's data (null when it carried none), labelled as a load. A
        // blocking diagnostic means nothing was accepted; the Form still shows what came back.
        const reported = out.data ?? null;
        const blocked = hasBlocking(out.errors);
        const phase = blocked ? "load-diagnostics" : "loaded";
        post({ type: "data-updated", data: reported, v: 2, phase, version: 1, editSeq: 0, source: "load" });
        post(
          blocked
            ? { type: "view-status", v: 2, phase, errors: out.errors }
            : { type: "view-status", v: 2, phase, editSeq: 0, data: reported, errors: out.errors },
        );
      } catch (e: any) {
        if (cancelled) return;
        setErrors([{ message: String(e?.message || e) } as CompileError]);
        post({ type: "view-status", v: 2, phase: "load-failed", reason: reasonOf(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, accessToken, origin]);

  // `data` is undefined while loading → the Form renders its "Working…" animation.
  return <Form state={{ data, errors, apply: () => {} }} />;
};
