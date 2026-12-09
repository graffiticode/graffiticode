// How a test server listens: on 127.0.0.1, port 0, and reached there.
//
// On macOS a wildcard listen can be handed a port another listener holds on
// 127.0.0.1 alone, and 127.0.0.1 on that port then reaches that listener: a
// 404 from a route that exists, or a 401 for a request that sent no
// credentials. #503 kept test servers off each other's ports by listening on
// every interface, the way supertest did. That can't keep them off listeners
// outside the run (editor or agent helpers, dev servers), which hold
// 127.0.0.1 ports of their own. A server bound to 127.0.0.1 is never given a
// port another listener holds there, so every test server, supertest's
// included (scripts/jest-supertest-loopback.mjs), binds 127.0.0.1.
// listen.spec.js pins this.
/**
 * @param {import("node:http").Server} server
 * @returns {Promise<string>} the server's URL, at 127.0.0.1
 */
export const listenForTest = server => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    server.off("error", reject);
    resolve(`http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`);
  });
});
