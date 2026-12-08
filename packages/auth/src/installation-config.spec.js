// I5: auth's startup with the installation registry (installation-config.js).
import { jest } from "@jest/globals";
import { buildInstallations } from "./installation-config.js";

const entry = (id, n, extra = {}) => ({
  id,
  callers: { actAs: { [`console-run@${id}-app.iam.gserviceaccount.com`]: { role: "console" } } },
  itemAuthority: { url: `https://console.${id}.example/a`, audience: `https://console.${id}.example` },
  actAsSecret: `${id}-act-as:${n}`,
  internalKey: `${id}-internal:${n}`,
  ...extra,
});
const registry = (...installations) => JSON.stringify({ revision: 2, installations });
const env = (over = {}) => ({
  INSTALLATION_REGISTRY: registry(entry("graffiticode", 1)),
  PINNED_SECRETS: JSON.stringify({ ACT_AS_GRANT_SECRET: "graffiticode-act-as:1", INTERNAL_API_KEY: "graffiticode-internal:1" }),
  ACT_AS_GRANT_SECRET: "g".repeat(32),
  INTERNAL_API_KEY: "gc-key",
  ...over,
});

describe("auth's installations at startup (I5)", () => {
  let logSpy;
  beforeEach(() => { logSpy = jest.spyOn(console, "log").mockImplementation(() => {}); });
  afterEach(() => logSpy.mockRestore());

  it("without INSTALLATION_REGISTRY: none, and today's environment configuration", () => {
    const log = jest.fn();
    expect(buildInstallations({}, { log })).toBeNull();
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "installation-registry", configured: false }));
  });

  it("loads the registry and each installation's credentials through PINNED_SECRETS", () => {
    const log = jest.fn();
    const found = buildInstallations(env(), { log });
    expect(found.revision).toBe(2);
    expect(found.credentials.graffiticode).toEqual({ actAsSecret: "g".repeat(32), internalKeys: ["gc-key"] });
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "installation-registry", configured: true, revision: 2, installations: ["graffiticode"] }));
    // Nothing logged names a secret value.
    expect(JSON.stringify(log.mock.calls)).not.toContain("gc-key");
  });

  it("refuses to start: an invalid registry, no PINNED_SECRETS, an unmounted reference, a short act-as secret", () => {
    expect(() => buildInstallations(env({ INSTALLATION_REGISTRY: "{" }))).toThrow();
    expect(() => buildInstallations(env({ PINNED_SECRETS: undefined }))).toThrow(/PINNED_SECRETS is not set/);
    expect(() => buildInstallations(env({ PINNED_SECRETS: JSON.stringify({ INTERNAL_API_KEY: "graffiticode-internal:1" }) }))).toThrow(/graffiticode-act-as:1 did not resolve/);
    expect(() => buildInstallations(env({ ACT_AS_GRANT_SECRET: "short" }))).toThrow(/at least 32/);
  });

  it("refuses two installations sharing a key value, and leniency with a second installation", () => {
    const two = registry(entry("graffiticode", 1), entry("artcompiler", 1));
    const pinned = JSON.stringify({ ACT_AS_GRANT_SECRET: "graffiticode-act-as:1", INTERNAL_API_KEY: "graffiticode-internal:1", B_ACT_AS: "artcompiler-act-as:1", B_KEY: "artcompiler-internal:1" });
    const values = { INSTALLATION_REGISTRY: two, PINNED_SECRETS: pinned, ACT_AS_GRANT_SECRET: "g".repeat(32), INTERNAL_API_KEY: "gc-key", B_ACT_AS: "b".repeat(32), B_KEY: "b-key" };
    expect(buildInstallations(values).revision).toBe(2);
    expect(() => buildInstallations({ ...values, B_KEY: "gc-key" })).toThrow(/same value/);
    expect(() => buildInstallations({ ...values, INSTALLATION_IDENTITY_LENIENT: "1" })).toThrow(/INSTALLATION_IDENTITY_LENIENT/);
    expect(buildInstallations({ ...env(), INSTALLATION_IDENTITY_LENIENT: "1" }).revision).toBe(2);
  });
});
