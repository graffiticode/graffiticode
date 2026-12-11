/* eslint-disable camelcase -- token-info's fields are snake_case */
// scripts/service-job-revoke.js's rules, offline: token-info, the credential,
// gcloud, Secret Manager and Firestore are fakes, and the act's store records
// what it is asked. The transaction itself is tested against the emulator
// (packages/auth/src/storage/service-job-revocations.spec.js).
import test from "node:test";
import assert from "node:assert/strict";
import { RevokeRefused, authFirestore, parse, reasonProblem, run } from "../lib/service-job-revoke.js";

const OPERATOR = "owner@example.com";
const TOKEN = "ya29.secret-access-token-value";
const T0 = Date.parse("2026-12-11T12:00:00Z");
const GOOD_INFO = { azp: "client-1", aud: "client-1", scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/cloud-platform", exp: "1795000000", expires_in: "3599", email: OPERATOR, email_verified: "true" };
const REGISTRY = {
  revision: 2,
  installations: [{
    id: "graffiticode",
    callers: { actAs: { "console-run@graffiticode-app.iam.gserviceaccount.com": { role: "console" } } },
    itemAuthority: { url: "https://console.graffiticode.example/api/item-authority", audience: "https://console.graffiticode.example" },
    actAsSecret: "act-as-grant-secret:1",
    internalKey: "auth-internal-api-key:2",
  }],
};
const DEPLOY = JSON.stringify({ services: { auth: { secrets: { INSTALLATION_REGISTRY: "installation-registry:2" } } } });

const world = ({ info = GOOD_INFO, infos = null, account = OPERATOR, registry = REGISTRY, registryStatus = 200, previous = null } = {}) => {
  const calls = { tokeninfo: 0, secretUrls: [], firestores: [], previews: [], revokes: [], actIds: [], printed: [] };
  const auth = { getAccessToken: async () => TOKEN };
  class Firestore {
    constructor(settings) {
      calls.firestores.push(settings);
    }
  }
  const deps = {
    root: "/repo",
    readFile: async path => {
      assert.equal(path, "/repo/deploy.json");
      return DEPLOY;
    },
    auth,
    Firestore,
    projectId: "graffiticode",
    createActs: db => {
      assert.ok(db instanceof Firestore);
      return {
        preview: async a => {
          calls.previews.push(a);
          return { installation: a.installation, previousCutoff: previous, newCutoff: a.cutoff, advances: previous === null || a.cutoff > previous, counts: { records: 2, alreadyRevoked: 0, coveredByCurrent: 0, newlyCovered: 1, after: 1 } };
        },
        revoke: async a => {
          calls.revokes.push(a);
          return { replayed: false, revokedBefore: a.cutoff, audit: { ...a, previousCutoff: a.expectPrevious, newCutoff: a.cutoff } };
        },
      };
    },
    fetch: async (url, init = {}) => {
      if (url === "https://oauth2.googleapis.com/tokeninfo") {
        assert.equal(new URLSearchParams(init.body).get("access_token"), TOKEN);
        const i = infos ? infos[Math.min(calls.tokeninfo, infos.length - 1)] : info;
        calls.tokeninfo++;
        return { ok: true, status: 200, json: async () => i };
      }
      calls.secretUrls.push(url);
      assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
      return { ok: registryStatus === 200, status: registryStatus, json: async () => ({ payload: { data: Buffer.from(JSON.stringify(registry)).toString("base64") } }) };
    },
    gcloudAccount: async () => account,
    randomUUID: () => "11111111-2222-4333-8444-555555555555",
    now: () => T0 + 60_000,
    onActId: id => calls.actIds.push(id),
  };
  return { deps, calls };
};

const previewArgs = (extra = []) => ["preview", "graffiticode", "--cutoff", "2026-12-11T12:00:00Z", "--operator", OPERATOR, ...extra];
const revokeArgs = (extra = []) => ["revoke", "graffiticode", "--cutoff", "2026-12-11T12:00:00Z", "--expect-previous", "none", "--reason", "issuer credential compromised", "--operator", OPERATOR, ...extra];

const refusal = async (promise, reason) => {
  await assert.rejects(promise, e => e instanceof RevokeRefused && e.reason === reason);
};

test("parse: preview and revoke take exactly their options", () => {
  assert.deepEqual(parse(previewArgs()), { command: "preview", installation: "graffiticode", cutoff: T0, operator: OPERATOR, project: "graffiticode", expectPrevious: null, reason: null, actId: null });
  const r = parse(revokeArgs());
  assert.equal(r.expectPrevious, null);
  assert.equal(r.reason, "issuer credential compromised");
  assert.equal(parse(revokeArgs()).cutoff, T0);
  assert.equal(parse(["revoke", "graffiticode", "--cutoff", "2026-12-11T12:00:00Z", "--expect-previous", "2026-12-10T00:00:00.123Z", "--reason", "x", "--operator", OPERATOR]).expectPrevious, Date.parse("2026-12-10T00:00:00.123Z"));
  for (const bad of [
    [],
    ["revoke"],
    ["revoke", "Bad Id", "--cutoff", "2026-12-11T12:00:00Z"],
    previewArgs(["--reason", "x"]),
    ["preview", "graffiticode", "--cutoff", "2026-12-11 12:00", "--operator", OPERATOR],
    ["preview", "graffiticode", "--cutoff", "2026-12-11T12:00:00+01:00", "--operator", OPERATOR],
    ["preview", "graffiticode", "--cutoff", "2026-12-11T12:00:00Z"],
    revokeArgs().filter((_, i, a) => a[i] !== "--expect-previous" && a[i - 1] !== "--expect-previous"),
    revokeArgs(["--act-id", "not-a-uuid"]),
    revokeArgs(["--operator", OPERATOR]),
  ]) assert.throws(() => parse(bad), e => e instanceof RevokeRefused && e.reason === "usage", JSON.stringify(bad));
});

test("a reason never carries a credential or a grant", () => {
  assert.equal(reasonProblem("issuer credential compromised, per incident 42"), null);
  for (const bad of ["", " ", "a\nb", "x".repeat(501), "token eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.sig", "svc-grant.v1 abc", "ya29.a0AfH6SM", "key 1//0gAbCdEfGhIjKlMn", "A".repeat(40)]) {
    assert.ok(reasonProblem(bad), JSON.stringify(bad));
  }
});

test("preview: verifies the operator, checks the pinned registry, reads through the same client, writes nothing", async () => {
  const { deps, calls } = world();
  const out = await run(parse(previewArgs()), deps);
  assert.equal(out.command, "preview");
  assert.deepEqual(out.operator, { email: OPERATOR, verifiedVia: "tokeninfo", azp: "client-1" });
  assert.equal(out.registry, "installation-registry:2");
  assert.equal(out.previousCutoff, "none");
  assert.equal(out.newCutoff, "2026-12-11T12:00:00.000Z");
  assert.match(out.next, /^revoke graffiticode --cutoff 2026-12-11T12:00:00.000Z --expect-previous none /);
  assert.deepEqual(calls.secretUrls, ["https://secretmanager.googleapis.com/v1/projects/graffiticode/secrets/installation-registry/versions/2:access"]);
  assert.deepEqual(calls.firestores, [{ projectId: "graffiticode", auth: deps.auth }]);
  assert.equal(calls.revokes.length, 0);
  assert.doesNotMatch(JSON.stringify(out), /ya29/);
});

test("revoke: the identity twice, then one act with the verified operator and its id announced first", async () => {
  const { deps, calls } = world();
  const out = await run(parse(revokeArgs()), deps);
  assert.equal(calls.tokeninfo, 2);
  assert.deepEqual(calls.actIds, ["11111111-2222-4333-8444-555555555555"]);
  assert.deepEqual(calls.revokes, [{
    actId: "11111111-2222-4333-8444-555555555555",
    installation: "graffiticode",
    cutoff: T0,
    expectPrevious: null,
    reason: "issuer credential compromised",
    operator: { email: OPERATOR, verifiedVia: "tokeninfo", azp: "client-1" },
    at: T0 + 60_000,
  }]);
  assert.equal(out.revokedBefore, "2026-12-11T12:00:00.000Z");
  assert.doesNotMatch(JSON.stringify(out), /ya29/);
});

test("revoke: a retry reuses the given act id", async () => {
  const { deps, calls } = world();
  await run(parse(revokeArgs(["--act-id", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"])), deps);
  assert.equal(calls.revokes[0].actId, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
});

test("refusals before any Firestore client: service account, operator or gcloud mismatch, unverified email", async () => {
  const cases = [
    [{ info: { ...GOOD_INFO, email: "auth-run@graffiticode.iam.gserviceaccount.com" }, account: "auth-run@graffiticode.iam.gserviceaccount.com" }, "service-account", ["--operator", "auth-run@graffiticode.iam.gserviceaccount.com"]],
    [{ info: { ...GOOD_INFO, email: "someone@example.com" } }, "operator-mismatch", []],
    [{ account: "other@example.com" }, "gcloud-account-mismatch", []],
    [{ info: { ...GOOD_INFO, email_verified: "false" } }, "email-unverified", []],
  ];
  for (const [w, reason, ops] of cases) {
    const { deps, calls } = world(w);
    const args = ops.length ? ["preview", "graffiticode", "--cutoff", "2026-12-11T12:00:00Z", ...ops] : previewArgs();
    await refusal(run(parse(args), deps), reason);
    assert.equal(calls.firestores.length, 0, reason);
    assert.equal(calls.secretUrls.length, 0, reason);
  }
});

test("refusals: an unlisted installation, an unreadable registry", async () => {
  {
    const { deps, calls } = world();
    await refusal(run(parse(["preview", "artcompiler", "--cutoff", "2026-12-11T12:00:00Z", "--operator", OPERATOR]), deps), "installation-unlisted");
    assert.equal(calls.firestores.length, 0);
  }
  {
    const { deps, calls } = world({ registryStatus: 403 });
    await refusal(run(parse(previewArgs()), deps), "registry-unreadable");
    assert.equal(calls.firestores.length, 0);
  }
});

test("revoke refuses a cutoff after now, and an identity that changed between checks, and acts on neither", async () => {
  {
    const { deps, calls } = world();
    await refusal(run(parse(["revoke", "graffiticode", "--cutoff", "2026-12-11T12:05:00Z", "--expect-previous", "none", "--reason", "x", "--operator", OPERATOR]), deps), "cutoff-in-future");
    assert.equal(calls.revokes.length, 0);
  }
  {
    const { deps, calls } = world({ infos: [GOOD_INFO, { ...GOOD_INFO, email: "other@example.com" }] });
    await refusal(run(parse(revokeArgs()), deps), "operator-mismatch");
    assert.equal(calls.revokes.length, 0);
    assert.equal(calls.actIds.length, 0);
  }
});

test("auth's database opens only with the verified client, on the default database", () => {
  class Firestore {
    constructor(settings) {
      this.settings = settings;
    }
  }
  assert.throws(() => authFirestore({ Firestore, projectId: "graffiticode", auth: null }), e => e.reason === "no-auth-client");
  const auth = { getAccessToken: async () => TOKEN };
  assert.deepEqual(authFirestore({ Firestore, projectId: "graffiticode", auth }).settings, { projectId: "graffiticode", auth });
});
