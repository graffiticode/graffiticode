import { createApp } from "../app.js";
import { createClient } from "../client/remote.js";

export const startAuthApp = async () => {
  const deps = createApp();
  let server;

  // On 127.0.0.1, where it is reached, as every test server listens
  // (scripts/jest-supertest-loopback.mjs): no other listener can be handed its
  // port, and "localhost" can't resolve to another address.
  await new Promise(resolve => {
    server = deps.app.listen(0, "127.0.0.1", () => resolve(undefined));
  });

  // @ts-expect-error TS-MIGRATE: assigned in the listen callback before use
  const url = `http://127.0.0.1:${server.address().port}`;
  const client = createClient(url);

  const cleanUp = async () => {
    await new Promise(resolve => server.close(resolve));
  };

  return { ...deps, url, client, cleanUp };
};
