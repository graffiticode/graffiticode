// The independent validator (phase 5): it accepts every reviewed board, rejects every negative the
// Rust's validate.rs writes (conformance/negatives.json) on the check it names, and rejects the
// mirror's own probes, which break obligations no shared negative exercises.
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { semantic, validate } from "./index.js";
import { capBox } from "./validate.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const tests = join(root, "crates/core/tests");
const read = (f: string) => JSON.parse(readFileSync(join(tests, f), "utf8"));
const expected: Record<string, { data?: any }> = read("expected.json");
const asts = new Map<string, unknown>([...read("cases.json"), ...read("doc-cases.json")].map((p: any) => [p.name, p.ast]));

async function verdict(program: string, candidate: any) {
  const { board } = await semantic(asts.get(program));
  return validate(board!, candidate);
}
const failed = (v: ReturnType<typeof validate>) => v.checks.filter((c) => c.required && c.status !== "pass").map((c) => c.name);
const REQUIRED = ["preservation", "geometry", "text-fit", "peer-clearance", "containment", "order", "routes", "labels"];

describe("the snapshot regression: every reviewed board in expected.json is accepted", () => {
  const boards = Object.entries(expected).filter(([, x]) => x.data);
  it("covers the reviewed boards", () => expect(boards.length).toBeGreaterThan(50));
  for (const [name, x] of boards)
    it(name, async () => {
      const { report, ...candidate } = x.data;
      const v = await verdict(name, candidate);
      expect(failed(v), JSON.stringify(v.checks.filter((c) => c.status === "fail"))).toEqual([]);
      expect(v.accepted).toBe(true);
      // the same check names, scopes and statuses as the board's own report
      expect(v.checks.map(({ name, scope, required, status }) => ({ name, scope, required, status }))).toEqual(
        report.checks.map(({ name, scope, required, status }: any) => ({ name, scope, required, status })),
      );
    });
  it("never passes a native check", async () => {
    const v = await verdict("planning", expected.planning.data);
    expect(v.checks.map((c) => c.name)).toEqual([...REQUIRED, "native-text-fit", "native-labels"]);
    for (const c of v.checks.filter((c) => c.name.startsWith("native-"))) expect([c.status, c.required, c.scope]).toEqual(["unverified", false, "native-unverified"]);
  });
});

const negativesFile = join(tests, "conformance/negatives.json");
describe("the Rust's negatives (conformance/negatives.json): each rejected on its check", () => {
  const negatives: any[] = existsSync(negativesFile) ? JSON.parse(readFileSync(negativesFile, "utf8")) : [];
  it("has the shared cases (npm run rust:fixtures writes them)", () => expect(negatives.length).toBeGreaterThan(0));
  for (const n of negatives)
    it(`${n.test} #${n.n}: ${n.check}`, async () => {
      const v = await verdict(n.program, n.candidate);
      expect(v.accepted).toBe(false);
      expect(failed(v)).toContain(n.check);
    });
});

// ------------------------------------------------------------------ the mirror's own probes

const board = (name: string) => {
  const { report, ...b } = structuredClone(expected[name].data);
  return b;
};
function node(b: any, id: string): any {
  for (const p of b.pages)
    for (const n of p.nodes) {
      if (n.id === id) return n;
      for (const m of n.nodes ?? []) if (m.id === id) return m;
    }
  throw new Error(`no node ${id}`);
}
/** Move a mark (and its content stays relative), or a section with its members and title. */
function move(b: any, id: string, dx: number, dy: number) {
  const n = node(b, id);
  n.x += dx;
  n.y += dy;
  if (n.titleFrame) {
    n.titleFrame.x += dx;
    n.titleFrame.y += dy;
  }
  for (const m of n.nodes ?? []) {
    m.x += dx;
    m.y += dy;
  }
}

const probes: { name: string; program: string; check: string; message?: RegExp; mutate: (b: any) => void }[] = [
  // preservation
  { name: "a changed fill", program: "retro", check: "preservation", mutate: (b) => (node(b, "shipped").fill = "pink") },
  { name: "a changed font size", program: "planning", check: "preservation", mutate: (b) => (node(b, "idea").fontSize = 40) },
  { name: "a changed shape kind", program: "flow-return", check: "preservation", mutate: (b) => (node(b, "fetch").shapeType = "SQUARE") },
  { name: "a changed cap", program: "planning", check: "preservation", mutate: (b) => (node(b, "idea-plan").toCap = "NONE") },
  { name: "a dropped dash", program: "flow-return", check: "preservation", mutate: (b) => delete node(b, "retry").lineStyle },
  { name: "a changed label", program: "planning", check: "preservation", mutate: (b) => (node(b, "idea-plan").label = "grow") },
  { name: "a renamed section", program: "retro", check: "preservation", mutate: (b) => (node(b, "improve").name = "Improve") },
  { name: "a renamed page", program: "planning", check: "preservation", mutate: (b) => (b.pages[0].name = "Plans") },
  { name: "a changed board title", program: "planning", check: "preservation", mutate: (b) => (b.title = "Other") },
  { name: "a lowered group dropped", program: "agenda", check: "preservation", mutate: (b) => (b.pages[0].groups = []) },
  { name: "a group member dropped", program: "agenda", check: "preservation", mutate: (b) => b.pages[0].groups[0].members.pop() },
  {
    name: "a repeated mark",
    program: "planning",
    check: "preservation",
    mutate: (b) => b.pages[0].nodes.push({ ...node(b, "idea"), y: 400 }),
  },
  // geometry
  { name: "a fractional position", program: "planning", check: "geometry", mutate: (b) => (node(b, "idea").x = 0.5) },
  { name: "a mark off its page", program: "planning", check: "geometry", mutate: (b) => (b.pages[0].width = 600) },
  { name: "a sticky neither square nor wide", program: "planning", check: "text-fit", message: /is 240 or 416 wide/, mutate: (b) => (node(b, "plan").width = 300) },
  { name: "a non-finite route point", program: "planning", check: "geometry", mutate: (b) => (node(b, "idea-plan").route[1].x = null) },
  // text-fit
  { name: "a wrong line height", program: "agenda", check: "text-fit", mutate: (b) => (node(b, "heading").lineHeight = 1.5) },
  { name: "a label's lines that do not re-join", program: "planning", check: "text-fit", mutate: (b) => (node(b, "idea-plan").labelLines[0].text = "dev") },
  {
    name: "a label box narrower than its line and padding",
    program: "planning",
    check: "labels",
    mutate: (b) => {
      const k = node(b, "idea-plan");
      k.labelBox.x += 10;
      k.labelBox.w -= 20;
    },
  },
  { name: "a section title band narrower than its name", program: "retro", check: "text-fit", mutate: (b) => (node(b, "improve").titleFrame.w = 40) },
  // peer clearance: no overlap, but closer than the gutter
  { name: "peers 40px apart", program: "planning", check: "peer-clearance", mutate: (b) => move(b, "plan", -137, 0) },
  // containment
  { name: "a member over its section's padding", program: "retro", check: "containment", mutate: (b) => (node(b, "flaky").x -= 12) },
  { name: "a title band off its border", program: "retro", check: "containment", mutate: (b) => (node(b, "actions").titleFrame.y += 10) },
  // order
  { name: "a violated COLUMN", program: "retro", check: "order", mutate: (b) => (move(b, "shipped", 0, 288), move(b, "pairing", 0, -288)) },
  { name: "a violated FLOW LEFT before", program: "flow-reversed", check: "order", mutate: (b) => (move(b, "one", -376, 0), move(b, "two", 432, 0)) },
  { name: "a violated FLOW UP before", program: "flow-reversed", check: "order", mutate: (b) => (move(b, "low", 0, -336), move(b, "high", 0, 336)) },
  { name: "a GRID heading beside its cells", program: "grid-header-floor", check: "order", mutate: (b) => (move(b, "a", 448, -240)) },
  // routes
  {
    name: "a cap box within the clearance of another mark",
    program: "thick-strokes",
    check: "routes",
    message: /cap at "b" comes within 8px of shape "a"/,
    mutate: (b) => (node(b, "a").x += 10),
  },
  {
    name: "two connectors running along one another",
    program: "thick-strokes",
    check: "routes",
    message: /run along one another/,
    mutate: (b) => {
      const k = node(b, "a-b");
      k.fromSide = k.toSide = "TOP";
      k.waypoints = [{ x: 88, y: 44 }, { x: 312, y: 44 }];
      k.route = [{ x: 88, y: 116 }, ...k.waypoints, { x: 312, y: 116 }];
    },
  },
  {
    name: "a leg back through its own start",
    program: "self-loop-parallel",
    check: "routes",
    mutate: (b) => {
      const k = node(b, "loop");
      k.waypoints = [{ x: 159, y: 295 }, { x: 200, y: 295 }, { x: 200, y: 20 }, { x: 22, y: 20 }, { x: 22, y: 158 }];
      k.route = [{ x: 159, y: 246 }, ...k.waypoints, { x: 71, y: 158 }];
    },
  },
  {
    name: "a leg over a section title",
    program: "retro",
    check: "routes",
    mutate: (b) =>
      b.pages[0].nodes.push({
        ...structuredClone(expected.planning.data.pages[0].nodes[2]),
        id: "x",
        from: "shipped",
        to: "flaky",
        label: undefined,
        labelLines: undefined,
        labelBox: undefined,
        fromSide: "TOP",
        toSide: "TOP",
        waypoints: [{ x: 144, y: 14 }, { x: 504, y: 14 }],
        route: [{ x: 144, y: 58 }, { x: 144, y: 14 }, { x: 504, y: 14 }, { x: 504, y: 58 }],
      }),
  },
  // labels
  { name: "a label on the wrong leg", program: "flow-return", check: "labels", mutate: (b) => (node(b, "retry").labelLeg = 0) },
  {
    name: "a label on another label",
    program: "self-loop-parallel",
    check: "labels",
    mutate: (b) => {
      const k = node(b, "ab1");
      k.labelBox = { ...node(b, "ab2").labelBox };
    },
  },
  { name: "a label without its box", program: "planning", check: "labels", mutate: (b) => delete node(b, "idea-plan").labelBox },
];

describe("the mirror's own probes: obligations no shared negative exercises", () => {
  it("every reviewed board they start from is accepted", async () => {
    for (const p of new Set(probes.map((p) => p.program))) expect((await verdict(p, board(p))).accepted).toBe(true);
  });
  for (const p of probes)
    it(`${p.program}: ${p.name} fails ${p.check}`, async () => {
      const b = board(p.program);
      p.mutate(b);
      const v = await verdict(p.program, b);
      expect(v.accepted).toBe(false);
      expect(failed(v)).toContain(p.check);
      if (p.message) expect(v.checks.find((c) => c.name === p.check)!.failures!.join("\n")).toMatch(p.message);
    });
});

describe("a cap box is axis-aligned (§8 routes)", () => {
  it("a slightly slanted capped leg: the end and the point L back, widened L / 2 across the dominant axis", () => {
    // a THIN leg arriving at (100, 50) from (0, 40): mostly horizontal, L = max(16, 5 × 4) = 20
    const end = { x: 100, y: 50 };
    const toward = { x: 0, y: 40 };
    const r = capBox(end, toward, 4);
    const k = 20 / Math.hypot(100, 10);
    const back = { x: 100 - 100 * k, y: 50 - 10 * k };
    expect(r.x).toBeCloseTo(back.x, 9);
    expect(r.w).toBeCloseTo(100 - back.x, 9);
    expect(r.y).toBeCloseTo(back.y - 10, 9);
    expect(r.h).toBeCloseTo(50 - back.y + 20, 9);
    // not the bounding box of a rectangle rotated along the leg, which reaches past the end point
    expect(r.x + r.w).toBe(100);
  });
  it("a tie is horizontal; a vertical leg widens across x", () => {
    expect(capBox({ x: 0, y: 0 }, { x: 10, y: 10 }, 4)).toEqual({ x: 0, y: -10, w: 20 / Math.SQRT2, h: 20 / Math.SQRT2 + 20 });
    expect(capBox({ x: 50, y: 100 }, { x: 50, y: 0 }, 8)).toEqual({ x: 30, y: 60, w: 40, h: 40 });
  });
});
