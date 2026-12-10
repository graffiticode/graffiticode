// SPDX-License-Identifier: MIT
// Test-only stand-in for `use-sync-external-store/shim`, which swr imports. The real shim is
// CommonJS: it `require`s "react", which Vitest resolves from the repo root (React 19) and
// vitest.config.ts's aliases can't reach. On React 18 the real shim simply returns React's own
// `useSyncExternalStore` (its fallback is only for React < 18). The /form bundle resolves it
// against the view's React 18 (vite.embed.config.ts dedupe), so this is what production runs.
export { useSyncExternalStore } from "react";
