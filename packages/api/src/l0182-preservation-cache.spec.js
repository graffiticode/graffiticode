// L0182's static preservation (languages/l0182/crates/core/src/preserve.rs) chooses a survey's
// version while the model is built, so a manifest is an input to every cache the API keeps for
// L0182. Its lock (crates/core/preservation.lock.json) ties each manifest to a generation label,
// and the API keys the model cache, the stage cache and the compile store by that generation:
// a manifest change is a generation change, and nothing cached under one is served under another.
// (The api's release tests run without languages/, so the lock's own binding to deploy.json is
// checked by scripts/test/l0182-preservation.test.js; these are its two labels.)
import { modelCacheKey } from "./model-cache.js";
import { stageCacheKey } from "./interpret.js";
import { getLanguageGenerations, languageGenerationSuffix } from "./generation.js";

const lock = { generation: "rust-1" };
const NEXT = "rust-2-p01234567";

describe("L0182 preservation and the API's caches", () => {
  it("accepts a manifest's generation label as a switch generation", () => {
    expect(getLanguageGenerations({ COMPILE_GENERATION_L0182: NEXT })).toEqual({ "0182": NEXT });
    expect(getLanguageGenerations({ COMPILE_GENERATION_L0182: lock.generation })).toEqual({ "0182": lock.generation });
  });

  it("keeps the model cache, stage cache and compile store apart across manifests", () => {
    const code = { 1: { tag: "PROG", elts: [] }, root: 1 };
    const model = { lang: "0182", kind: "value", value: { survey: { instance: "civic-priorities-3" } } };
    const base = { lang: "0182", code, options: {}, baseUrl: "https://l0182.example" };
    expect(modelCacheKey({ ...base, generation: lock.generation })).not.toBe(modelCacheKey({ ...base, generation: NEXT }));
    const stage = { lang: "0182", interpreterLang: "0182", model, revision: "r", options: {}, mode: "present", authority: "anonymous", input: {} };
    expect(stageCacheKey({ ...stage, generation: lock.generation })).not.toBe(stageCacheKey({ ...stage, generation: NEXT }));
    const tasks = [{ lang: "0182" }];
    expect(languageGenerationSuffix(tasks, { "0182": lock.generation })).toBe(`@L0182=${lock.generation}`);
    expect(languageGenerationSuffix(tasks, { "0182": NEXT })).toBe(`@L0182=${NEXT}`);
  });
});
