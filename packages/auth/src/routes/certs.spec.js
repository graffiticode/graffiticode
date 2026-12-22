import request from "supertest";
import { startAuthApp } from "../testing/app.js";

const KEY = "test-internal-key";

describe("routes/certs", () => {
  let authApp;
  let previous;
  beforeEach(async () => {
    previous = process.env.INTERNAL_API_KEY;
    process.env.INTERNAL_API_KEY = KEY;
    authApp = await startAuthApp();
  });

  afterEach(async () => {
    if (previous === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = previous;
    await authApp.cleanUp();
  });

  const kids = async path => (await request(authApp.app).get(path).expect(200)).body.keys.map(k => k.kid);

  it.each(["/certs", "/v1/certs"])("returns the public keys at %s without a key", async path => {
    expect(Array.isArray(await kids(path))).toBe(true);
  });

  it.each(["/certs", "/v1/certs"])("refuses rotation at %s without the internal key, or with a wrong one, and adds no key", async path => {
    const before = await kids(path);
    await request(authApp.app).post(path).expect(403);
    await request(authApp.app).post(path).set("X-Internal-API-Key", "wrong").expect(403);
    expect(await kids(path)).toEqual(before);
  });

  it.each(["/certs", "/v1/certs"])("rotates at %s with the internal key", async path => {
    const before = await kids(path);
    await request(authApp.app).post(path).set("X-Internal-API-Key", KEY).expect(200);
    expect((await kids(path)).length).toBe(before.length + 1);
  });
});
