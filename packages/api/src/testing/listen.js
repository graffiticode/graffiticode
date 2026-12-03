// How a test server listens (#503): on every interface, port 0, the way
// supertest's request(app) does, and reached at 127.0.0.1.
//
// A server bound to 127.0.0.1 alone does not reserve its port for a wildcard
// listener: on macOS a later listen(0) on every interface can be handed the same
// port, and a request to 127.0.0.1 on it then reaches the 127.0.0.1-only server.
// supertest listens on every interface for each request, so a fake language,
// Policy or command server bound to 127.0.0.1 could answer a request meant for
// the app under test: a 404 from a route that exists, or a 401 for a request
// that sent no credentials. Two servers on every interface never share a port.
// listen.spec.js pins both behaviours.
/**
 * @param {import("node:http").Server} server
 * @returns {Promise<string>} the server's URL, at 127.0.0.1
 */
export const listenForTest = server => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, () => {
    server.off("error", reject);
    resolve(`http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`);
  });
});
