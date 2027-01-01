// SPDX-License-Identifier: MIT
/**
 * The brief's form panels (R1 slice 5): Snapshot, Synchronization, View, Layout and motion,
 * Recent changes, Reset and Open in Figma. They show what the frame records and the display
 * say; a control sends `frame-settings` through the host, which is what enforces who may change
 * a frame. Without a writable host every control is disabled.
 */
import type { FrameRow, FramesClient, FramesState } from "./frames";
import type { SoftwareViewData } from "./SoftwareView";

export interface Change {
  kind: string;
  entity: "module" | "function" | "call";
  id: string;
  from?: unknown;
  to?: unknown;
  at: string | null;
}

const STATE_LINES: Record<string, string> = {
  pending: "Pending refresh",
  current: "Current",
  "pending-acceptance": "Waiting for the latest revision to compile",
  "render-error": "Render error",
};

const ERRORS: Record<string, string> = {
  "read-only": "This frame can't be changed from here.",
  "unlisted-frame": "That frame is no longer bound to this item.",
  "baseline-unavailable": "That baseline is no longer an accepted revision of this item.",
  "display-rejected": "The display for this frame didn't compile.",
  "display-unavailable": "The display for this frame couldn't be computed. It will be tried again.",
  "no-accepted-revision": "No revision of this item has compiled yet.",
  forbidden: "Frame settings need a full account.",
  not_found: "Frames are available for your own items only.",
  unavailable: "The console couldn't be reached. It will be tried again.",
};
export const errorLine = (code: string) => ERRORS[code] ?? `Error: ${code}`;

const short = (id: string | null | undefined) => (id ? (id.length > 12 ? `${id.slice(0, 12)}…` : id) : "none");
const when = (at: number | undefined) => (typeof at === "number" ? new Date(at).toISOString().replace(".000Z", "Z") : "never");
const sourceText = (v: any) => (v && typeof v === "object" ? `${v.path}${v.line !== undefined ? `:${v.line}` : ""}` : String(v ?? "none"));

/** `https://www.figma.com/design/<fileKey>?node-id=<nodeId with - for :>`, or null. */
export function figmaUrl(location: FrameRow["location"]): string | null {
  if (!location?.fileKey || !location.nodeId) return null;
  return `https://www.figma.com/design/${encodeURIComponent(location.fileKey)}?node-id=${encodeURIComponent(location.nodeId.replace(/:/g, "-"))}`;
}

/** One line per change, naming old and new owners and, for a node, its callers in the view. */
export function changeLine(c: Change, data: SoftwareViewData): string {
  const name = (id: unknown) => data.nodes.find((n) => n.id === id)?.name ?? String(id ?? "none");
  switch (c.kind) {
    case "moved": {
      const callers = data.view.edges.filter((e) => e.to === c.at).map((e) => name(e.from));
      return `${c.entity} ${name(c.id)} moved from ${name(c.from)} to ${name(c.to)}${callers.length ? `; called by ${callers.join(", ")}` : ""}`;
    }
    case "renamed":
      return `${c.entity} ${c.id} renamed from ${String(c.from)} to ${String(c.to)}`;
    case "relocated":
      return `${c.entity} ${name(c.id)} relocated from ${sourceText(c.from)} to ${sourceText(c.to)}`;
    case "reclassified":
      return `call ${c.id} is now ${c.to ? "inferred" : "declared"}`;
    default:
      return `${c.entity} ${c.entity === "call" ? c.id : name(c.id)} ${c.kind}`;
  }
}

/** Static highlights for the preview: the label each visible box or drawn edge carries. */
export function highlightsOf(changes: Change[] | undefined, data: SoftwareViewData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of changes ?? []) {
    if (!c.at) continue;
    const label = c.kind === "moved" ? `moved from ${data.nodes.find((n) => n.id === c.from)?.name ?? c.from}` : c.kind;
    out[c.at] = out[c.at] ? `${out[c.at]}, ${label}` : label;
  }
  return out;
}

const Section = ({ title, children }: { title: string; children: any }) => (
  <section className="l0189-panel" aria-label={title}>
    <h3>{title}</h3>
    {children}
  </section>
);

export const Panels = ({ data, frames, client }: { data: SoftwareViewData; frames: FramesState; client: FramesClient | null }) => {
  const row = frames.frames.find((f) => f.frameId === frames.selected) ?? null;
  const display = frames.display && frames.display.frameId === row?.frameId ? frames.display : null;
  const canEdit = !!client && frames.answered && frames.writable && !!row;
  const send = (settings: Record<string, unknown>) => row && client?.settings(row.frameId, settings);
  const view: any = data.view;
  const overrides: any = view.overrides ?? {};
  const modules = data.nodes.filter((n) => n.kind === "module");
  const changes: Change[] = (data as any).changes ?? [];
  const baseline = row?.baseline?.taskId ?? "";
  const pins = Object.entries(view.pins ?? row?.pins ?? {}) as [string, [number, number]][];
  const url = figmaUrl(row?.location ?? null);
  return (
    <div className="l0189-panels">
      {!frames.answered && (
        <p className="l0189-note" data-testid="read-only">
          Read-only: open this item in the Graffiticode console to change how its Figma frames show it.
        </p>
      )}
      {frames.answered && !frames.writable && <p className="l0189-note" data-testid="read-only">Read-only.</p>}
      {frames.error && <p className="l0189-error" role="status">{errorLine(frames.error)}</p>}

      <Section title="Snapshot">
        <dl>
          <dt>Repository</dt><dd>{data.snapshot.repo}</dd>
          <dt>Revision</dt><dd>{data.snapshot.revision}</dd>
          <dt>Read at</dt><dd>{data.snapshot.time}</dd>
          {data.scope && (<><dt>Scope</dt><dd>{data.scope}</dd></>)}
          {display && (<><dt>Item revision</dt><dd>{display.taskId}</dd></>)}
        </dl>
      </Section>

      {frames.answered && (
        <Section title="Synchronization">
          {frames.frames.length === 0 ? (
            <p>No Figma frame yet. To bind one, watch this item in the Graffiticode Figma plugin.</p>
          ) : (
            <>
              {frames.frames.length > 1 && (
                <label>
                  Frame{" "}
                  <select value={frames.selected ?? ""} onChange={(e) => client?.select(e.target.value)} aria-label="Frame">
                    {frames.frames.map((f) => (
                      <option key={f.frameId} value={f.frameId}>{`${short(f.frameId)}${f.location?.nodeId ? ` · node ${f.location.nodeId}` : ""}`}</option>
                    ))}
                  </select>
                </label>
              )}
              {row && (
                <>
                  <p className="l0189-sync" data-state={row.state}>
                    <strong>{STATE_LINES[row.state] ?? row.state}</strong>
                    {row.state === "render-error" && row.ack?.error ? `: ${row.ack.error}` : ""}
                  </p>
                  <dl>
                    <dt>Requested view</dt><dd>{row.viewId}</dd>
                    <dt>Item revision shown</dt><dd>{short(row.displayedTaskId)}</dd>
                    <dt>Display version</dt><dd>{row.displayVersion}</dd>
                    <dt>Last acknowledged</dt>
                    <dd>{row.ack ? `${row.ack.viewId} · ${short(row.ack.taskId)} · version ${row.ack.displayVersion}` : "not yet"}</dd>
                    <dt>Last refresh</dt><dd>{when(row.ack?.at)}</dd>
                  </dl>
                </>
              )}
            </>
          )}
        </Section>
      )}

      <Section title="View">
        <label>
          Level{" "}
          <select aria-label="Level" disabled={!canEdit} value={view.level}
            onChange={(e) => send({ overrides: { ...overrides, level: e.target.value } })}>
            <option value="MODULE">Modules</option>
            <option value="FUNCTION">Functions</option>
          </select>
        </label>{" "}
        <label>
          <input type="checkbox" aria-label="Show calls" disabled={!canEdit} checked={(view.show ?? []).includes("CALLS")}
            onChange={(e) => send({ overrides: { ...overrides, show: e.target.checked ? ["CALLS"] : [] } })} />
          Calls
        </label>
        <ul className="l0189-modules">
          {modules.map((m) => {
            const open = (view.open ?? []).includes(m.id);
            const toggle = () => {
              const expand = (overrides.expand ?? []).filter((x: string) => x !== m.id);
              const collapse = (overrides.collapse ?? []).filter((x: string) => x !== m.id);
              send({ overrides: { ...overrides, expand: open ? expand : [...expand, m.id], collapse: open ? [...collapse, m.id] : collapse } });
            };
            return (
              <li key={m.id}>
                <button type="button" disabled={!canEdit} onClick={toggle} aria-label={`${open ? "Collapse" : "Expand"} ${m.name}`}>
                  {open ? "Collapse" : "Expand"}
                </button>{" "}
                {m.name}
              </li>
            );
          })}
        </ul>
      </Section>

      <Section title="Layout and motion">
        <p>Reduced motion: changes show as static highlights in the preview, at where each one is in this view.</p>
        {changes.length > 0 && (
          <ul className="l0189-highlights">
            {changes.filter((c) => c.at).map((c, i) => <li key={i} data-change={c.kind}>{changeLine(c, data)}</li>)}
          </ul>
        )}
        {pins.length > 0 ? (
          <ul className="l0189-pins">
            {pins.map(([id, [x, y]]) => (
              <li key={id}>
                {`${data.nodes.find((n) => n.id === id)?.name ?? id} pinned at ${x}, ${y}`}{" "}
                <button type="button" disabled={!canEdit} onClick={() => send({ unpin: id })} aria-label={`Unpin ${id}`}>Unpin</button>
              </li>
            ))}
          </ul>
        ) : (
          <p>No pinned modules. A module moved in Figma stays where it was put.</p>
        )}
        <button type="button" disabled={!canEdit || pins.length === 0} onClick={() => send({ reflow: true })}>Reflow</button>
      </Section>

      <Section title="Recent changes">
        {frames.answered && (
          <label>
            Compare with{" "}
            <select aria-label="Baseline" disabled={!canEdit} value={baseline}
              onChange={(e) => send({ baseline: e.target.value || null })}>
              <option value="">The revision before the latest</option>
              {[...frames.acceptance].reverse().map((a) => (
                <option key={a.seq} value={a.taskId}>{`${when(a.at)} · ${short(a.taskId)}`}</option>
              ))}
            </select>
          </label>
        )}
        {display?.error === "baseline-unavailable" && (
          <p className="l0189-error">
            {errorLine("baseline-unavailable")}{" "}
            <button type="button" disabled={!canEdit} onClick={() => send({ baseline: null })}>Use the default</button>
          </p>
        )}
        {changes.length === 0 ? (
          <p>No changes against the baseline.</p>
        ) : (
          (["module", "function", "call"] as const).map((entity) => {
            const list = changes.filter((c) => c.entity === entity);
            return list.length ? (
              <div key={entity} className="l0189-changes" data-entity={entity}>
                <h4>{entity === "call" ? "Calls" : entity === "module" ? "Modules" : "Functions"}</h4>
                <ul>{list.map((c, i) => <li key={i}>{changeLine(c, data)}</li>)}</ul>
              </div>
            ) : null;
          })
        )}
      </Section>

      <Section title="Reset">
        <button type="button" disabled={!canEdit} onClick={() => send({ reset: true })}>Reset to program defaults</button>
        <p>Clears this view's overrides. Pins and notes in Figma are kept.</p>
      </Section>

      {row?.location && (
        <Section title="Open in Figma">
          {url ? <a href={url} target="_blank" rel="noreferrer">Open the frame in Figma</a> : <p>{`Figma node ${row.location.nodeId}`}</p>}
        </Section>
      )}
    </div>
  );
};
