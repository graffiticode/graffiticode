// SPDX-License-Identifier: MIT
import { defineConfig } from "vitest/config";

// The compose-engine tests in test/ run against the built `dist` (`npm test` here builds first).
// See test/compose.spec.ts.
export default defineConfig({
  test: {
    include: ["test/**/*.spec.ts"],
    environment: "node",
  },
});
