// SPDX-License-Identifier: MIT
/**
 * L0189's preview: the compiled software view painted as the Figma plugin draws it. It lays out
 * nothing: every box and route comes from the compiler's `layout` (whole pixels, origin at the
 * top left, the first 104px reserved for the snapshot header).
 */
export interface SoftwareNode {
  id: string;
  kind: "module" | "function";
  name: string;
  parent: string | null;
  role?: string;
  source?: { path: string; line?: number };
}

export interface SoftwareViewData {
  type: "software-view";
  version: 1;
  snapshot: { repo: string; revision: string; time: string };
  scope?: string;
  nodes: SoftwareNode[];
  edges: { id: string; from: string; to: string; inferred: boolean }[];
  view: {
    level: string;
    visible: string[];
    open: string[];
    edges: { id: string; from: string; to: string; calls: string[]; inferred: boolean }[];
  };
  layout: {
    width: number;
    height: number;
    boxes: { id: string; x: number; y: number; w: number; h: number; open: boolean }[];
    routes: { edge: string; points: [number, number][] }[];
  };
}

export const isSoftwareView = (data: any): data is SoftwareViewData =>
  data?.type === "software-view" && data.version === 1 && Array.isArray(data.layout?.boxes);

/** `path:line`, or the path alone for a module. */
export const sourceLabel = (n: SoftwareNode): string =>
  n.source ? (n.source.line !== undefined ? `${n.source.path}:${n.source.line}` : n.source.path) : "";

/** What a closed module holds, for its summary line. */
function summary(id: string, nodes: SoftwareNode[]): string {
  const children = nodes.filter((n) => n.parent === id);
  const fns = children.filter((n) => n.kind === "function").length;
  const mods = children.length - fns;
  const parts = [];
  if (fns) parts.push(`${fns} function${fns === 1 ? "" : "s"}`);
  if (mods) parts.push(`${mods} module${mods === 1 ? "" : "s"}`);
  return parts.join(", ") || "empty";
}

/** Shortens text to about `chars` characters, keeping the end of a path (where the file is). */
const fit = (text: string, chars: number, keepEnd = false): string =>
  text.length <= chars ? text : keepEnd ? `…${text.slice(text.length - chars + 1)}` : `${text.slice(0, chars - 1)}…`;

/**
 * `highlights` marks boxes and drawn edges by id with a label (the form's static change
 * highlights, contract §11 `at`): an outline and the label above the box.
 */
export const SoftwareView = ({ data, highlights = {} }: { data: SoftwareViewData; highlights?: Record<string, string> }) => {
  const { layout, snapshot } = data;
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const drawn = new Map(data.view.edges.map((e) => [e.id, e]));
  const title = data.scope ?? snapshot.repo;
  return (
    <svg
      className="l0189-view"
      role="img"
      aria-label={`Software view: ${title}`}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      width={layout.width}
      height={layout.height}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <marker id="l0189-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#475569" />
        </marker>
      </defs>
      <rect x={0} y={0} width={layout.width} height={layout.height} fill="#f8fafc" />
      <g className="l0189-header" data-testid="header">
        <text x={40} y={44} className="l0189-title">
          {fit(title, 80)}
        </text>
        <text x={40} y={72} className="l0189-meta">
          {`${snapshot.repo} · ${snapshot.revision} · ${snapshot.time}`}
        </text>
      </g>
      {layout.boxes.map((b) => {
        const n = byId.get(b.id);
        if (!n) return null;
        const chars = Math.floor((b.w - 24) / 7);
        if (n.kind === "function") {
          return (
            <g key={b.id} data-node={b.id} className="l0189-function">
              <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={6} fill="#ffffff" stroke="#cbd5e1" />
              <text x={b.x + 10} y={b.y + 17} className="l0189-name">
                {fit(n.name, chars)}
              </text>
              <text x={b.x + 10} y={b.y + 32} className="l0189-source">
                {fit(sourceLabel(n), chars + 4, true)}
              </text>
            </g>
          );
        }
        return (
          <g key={b.id} data-node={b.id} className="l0189-module">
            <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={10} fill={b.open ? "#eef2ff" : "#e0e7ff"} stroke="#6366f1" />
            <text x={b.x + 12} y={b.y + 24} className="l0189-module-name">
              {fit(n.name, chars - 2)}
            </text>
            <text x={b.x + 12} y={b.y + 44} className="l0189-source">
              {fit(n.role ?? sourceLabel(n), chars + 2, !n.role)}
            </text>
            {!b.open && (
              <text x={b.x + 12} y={b.y + 74} className="l0189-summary">
                {summary(b.id, data.nodes)}
              </text>
            )}
          </g>
        );
      })}
      {layout.boxes.map((b) =>
        highlights[b.id] ? (
          <g key={`hl-${b.id}`} data-highlight={b.id} className="l0189-highlight">
            <rect x={b.x - 3} y={b.y - 3} width={b.w + 6} height={b.h + 6} rx={10} fill="none" stroke="#f59e0b" strokeWidth={3} />
            <text x={b.x} y={b.y - 7} className="l0189-highlight-label">
              {highlights[b.id]}
            </text>
          </g>
        ) : null,
      )}
      {layout.routes.map((r) => {
        const edge = drawn.get(r.edge);
        return (
          <polyline
            key={r.edge}
            data-edge={r.edge}
            points={r.points.map(([x, y]) => `${x},${y}`).join(" ")}
            fill="none"
            stroke={highlights[r.edge] ? "#f59e0b" : "#475569"}
            strokeWidth={highlights[r.edge] ? 3 : 1.5}
            data-highlight={highlights[r.edge] ? r.edge : undefined}
            strokeDasharray={edge?.inferred ? "6 4" : undefined}
            markerEnd="url(#l0189-arrow)"
          >
            <title>{`${r.edge}: ${edge?.calls.join(", ") ?? ""}${edge?.inferred ? " (inferred)" : ""}`}</title>
          </polyline>
        );
      })}
    </svg>
  );
};
