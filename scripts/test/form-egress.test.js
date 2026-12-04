// The renderer's reach (C5d; ISOLATE-01): l0013r's headless Chrome opens the
// api's /form, which redirects to the language's form host. That host is the
// api's own public resolver's answer (lang/base-url.js, wired into /form in
// app.js) over deploy.json's api env, and l0013r reaches it only through the
// egress proxy, which allows only l0013r's network.allow. Every language the
// api routes must therefore redirect to a host l0013r may reach, or its
// captures fail at start (L0187 on 2026-12-04: no PUBLIC_URL_L0187, so /form
// sent the renderer to l0187-sja7fatcta-uc.a.run.app, which the proxy refuses).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildGetBaseUrlForLanguage, buildGetPublicBaseUrlForLanguage } from "../../packages/api/src/lang/base-url.js";

const root = new URL("../../", import.meta.url);
const deploy = JSON.parse(readFileSync(new URL("deploy.json", root), "utf8"));
const services = deploy.services ?? deploy;
const network = JSON.parse(readFileSync(new URL("deploy/egress-proxy/production/network.json", root), "utf8"));
const isNonEmptyString = s => typeof s === "string" && s.length > 0;

// The form host for each language the api routes (BASE_URL_LNNNN), as /form
// resolves it with no per-user override.
export const formHosts = async env => {
  const getBaseUrlForLanguage = buildGetBaseUrlForLanguage({ isNonEmptyString, env, getConfig: () => ({}), getCompilerHost: () => null, getCompilerPort: () => null });
  const getPublic = buildGetPublicBaseUrlForLanguage({ isNonEmptyString, env, getBaseUrlForLanguage });
  const langs = Object.keys(env).filter(k => /^BASE_URL_L\d{4}$/.test(k)).map(k => k.slice("BASE_URL_L".length)).sort();
  return Promise.all(langs.map(async lang => ({ lang, host: new URL(await getPublic(lang)).host })));
};
export const unreachable = (hosts, allow) => hosts.filter(({ host }) => !allow.includes(host));

test("/form uses the public resolver this test models", () => {
  const app = readFileSync(new URL("packages/api/src/app.js", root), "utf8");
  assert.match(app, /buildFormRouter\(\{[^}]*getBaseUrlForLanguage: getPublicBaseUrlForLanguage/);
});

test("every routed language's form host is on l0013r's egress allowlist", async () => {
  const hosts = await formHosts(services.api.env);
  assert.ok(hosts.length >= 19, `only ${hosts.length} routed languages found`);
  assert.deepEqual(unreachable(hosts, services.l0013r.network.allow), []);
  // The api itself, where the renderer starts.
  assert.ok(services.l0013r.network.allow.includes("api.graffiticode.org"));
});

test("L0187 redirects to its canonical domain, which l0013r may reach", async () => {
  const hosts = await formHosts(services.api.env);
  assert.deepEqual(hosts.find(h => h.lang === "0187"), { lang: "0187", host: "l0187.graffiticode.org" });
  assert.ok(services.l0013r.network.allow.includes("l0187.graffiticode.org"));
  // The proxy's production model carries the same list.
  assert.deepEqual(network.services?.l0013r?.network?.allow ?? network.l0013r?.network?.allow, services.l0013r.network.allow);
});

test("a language without PUBLIC_URL redirects to its Cloud Run host and is reported", async () => {
  const env = { BASE_URL_L0187: "https://l0187-sja7fatcta-uc.a.run.app", BASE_URL_L0184: "https://l0184-x.a.run.app", PUBLIC_URL_L0184: "https://l0184.graffiticode.org" };
  const hosts = await formHosts(env);
  assert.deepEqual(unreachable(hosts, ["l0184.graffiticode.org", "l0187.graffiticode.org"]), [{ lang: "0187", host: "l0187-sja7fatcta-uc.a.run.app" }]);
});
