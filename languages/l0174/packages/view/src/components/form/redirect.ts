// SPDX-License-Identifier: MIT
// Where a submitted form may send the page: a web address, absolute or relative to `base`.
// The value is the form author's, so any other scheme is refused: `javascript:` would run the
// author's script in this page, as whoever is viewing the form. Returns the resolved address,
// or undefined when there is none to follow (the thank-you message then shows).
export function safeRedirect(value: unknown, base: string): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  try {
    const url = new URL(value, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}
