// SPDX-License-Identifier: MIT
// The platform API host, from the View's own page location (never from its URL's query): the
// local api in dev, api.graffiticode.org otherwise.
export function getApiUrl(): string {
  const host = window.document.location.host;
  return host.indexOf("localhost") === 0 ? "http://localhost:3100" : "https://api.graffiticode.org";
}
