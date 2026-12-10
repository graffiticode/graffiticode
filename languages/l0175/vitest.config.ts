import { defineConfig } from "vitest/config";

// Compose-engine tests live in packages/core/test and run against the built `dist`
// (the `test` script builds core first). See packages/core/test/compose.spec.ts.
// The view package also has pure-function unit tests (e.g. the Copy serializer in
// packages/view/src/components/form/copy.spec.ts).
export default defineConfig({
  // One React, as in packages/view/vite.embed.config.ts: the root hoists React 19 (and swr with
  // it) while the view pins 18. Without dedupe, swr's hooks run on a React whose dispatcher
  // react-dom 18 never sets, and the real-View tests throw "reading 'useContext'".
  resolve: { dedupe: ["react", "react-dom"] },
  test: {
    include: [
      "packages/core/test/**/*.spec.ts",
      "packages/view/src/**/*.spec.ts",
    ],
    // swr and the shared View are prebuilt ESM in node_modules; inline them so the dedupe above
    // applies to their `react` imports too.
    server: { deps: { inline: ["swr", "@graffiticode/l0000-view"] } },
    environment: "node",
  },
});
