import { defineConfig } from "vitest/config";
import { resolve } from "path";

// The React the /form bundle ships: the view package's own copy (18), not the root's (19).
const viewModules = resolve(import.meta.dirname, "packages/view/node_modules");

// Compose-engine tests live in packages/core/test and run against the built `dist`
// (the `test` script builds core first). See packages/core/test/compose.spec.ts.
// The view package also has pure-function unit tests (e.g. the Copy serializer in
// packages/view/src/components/form/copy.spec.ts).
export default defineConfig({
  // One React, and the one production uses. The root hoists React 19 (and swr with it) while the
  // view pins 18, which is what the /form bundle ships (see packages/view/vite.embed.config.ts).
  // A plain dedupe picks the root's 19, so every test resolves react and react-dom (and their
  // subpaths) from packages/view instead. view-v2.spec.ts asserts the version it ran on.
  resolve: {
    alias: [
      { find: /^react(\/.*)?$/, replacement: `${viewModules}/react$1` },
      { find: /^react-dom(\/.*)?$/, replacement: `${viewModules}/react-dom$1` },
      // swr's CommonJS shim would `require` the root's React 19; see the stand-in for why it
      // matches production.
      {
        find: /^use-sync-external-store\/shim(\/index\.js)?$/,
        replacement: resolve(import.meta.dirname, "tools/vitest/use-sync-external-store-shim.ts"),
      },
    ],
  },
  test: {
    include: [
      "packages/core/test/**/*.spec.ts",
      "packages/view/src/**/*.spec.ts",
    ],
    // swr and the shared View live in node_modules; inline them so the aliases above apply to
    // their imports too.
    server: { deps: { inline: ["swr", "@graffiticode/l0000-view"] } },
    environment: "node",
  },
});
