// SPDX-License-Identifier: MIT
// The package entry exports the relay rule (installation boundary I4), so a
// language with its own View (L0013) applies exactly the rule this View does.
import { describe, test, expect } from "vitest";
import * as entry from "./index";
import type { DataLoadSource } from "./index";
import { dataSourceFor as internal } from "./lib/api";

const ORIGIN = "https://console.graffiticode.org";
const search = (url: string) => `?url=${encodeURIComponent(url)}`;

describe("package entry: the relay rule", () => {
  test("exports dataSourceFor, the same function the View uses", () => {
    expect(typeof entry.dataSourceFor).toBe("function");
    expect(entry.dataSourceFor).toBe(internal);
  });

  test("the exported rule follows a relay on the origin host, with generations kept", () => {
    const out: DataLoadSource = entry.dataSourceFor(
      search(`${ORIGIN}/api/view/data?id=abc&generations=g1,g2`), "abc", { origin: ORIGIN });
    expect(out).toEqual({
      endpoint: `${ORIGIN}/api/view/data`,
      compileEndpoint: `${ORIGIN}/api/view/compile`,
      generations: "g1,g2",
    });
  });

  test("the exported rule keeps the api's /data, and refuses anything else", () => {
    expect(entry.dataSourceFor(search("https://api.graffiticode.org/data?id=abc&generation=g1"), "abc", { origin: ORIGIN }))
      .toEqual({ generation: "g1" });
    for (const url of [
      `${ORIGIN}/api/view/data?id=other`,                         // another id
      `https://evil.example/api/view/data?id=abc`,                // not the origin host
      `http://console.graffiticode.org/api/view/data?id=abc`,    // plain http
      `${ORIGIN}/api/view/data?id=abc&connection=c1`,             // a connection this view lacks
      `${ORIGIN}/api/other?id=abc`,                               // another path
    ]) {
      expect(entry.dataSourceFor(search(url), "abc", { origin: ORIGIN })).toEqual({});
    }
    expect(entry.dataSourceFor("", "abc", { origin: ORIGIN })).toEqual({});
  });
});
