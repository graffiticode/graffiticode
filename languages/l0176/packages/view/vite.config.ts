// Library build: publishes @graffiticode/l0000-view (the shared View + base Form) as ESM,
// with bundled types and an extracted style.css. React is external (peer dependency).
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";
import dts from "vite-plugin-dts";

export default defineConfig({
  build: {
    lib: {
      entry: resolve(import.meta.dirname, "src/index.ts"),
      formats: ["es"],
      fileName: () => "index.js",
      // Keep the extracted stylesheet at dist/style.css (the "./style.css" export); since
      // Vite 6 library mode otherwise names it after the package.
      cssFileName: "style",
    },
    rolldownOptions: {
      // @graffiticode/l0000-view is a dependency, so it stays external too. Bundled into this
      // library (Vite 8 / rolldown), its own `swr` import drags in SWR's CommonJS
      // use-sync-external-store shim, which rolldown turns into a runtime `require("react")`
      // that throws in the browser -- breaking every consumer of this package (the MCP server's
      // widgets). Consumers resolve it, and SWR with it, from node_modules.
      external: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "@graffiticode/l0000-view",
      ],
    },
    sourcemap: true,
    emptyOutDir: true,
  },
  // bundleTypes emits a single dist/index.d.ts (needs @microsoft/api-extractor).
  // Declarations come from src alone. tsconfig also includes `embed` (the dev harness), which
  // made `dist/src/…` the emitted root; the bundler then found no `dist/index.d.ts` and wrote
  // `export {}`, so a TypeScript consumer saw no exports (0.1.0 and the first 0.1.2 build).
  // Tests aren't part of the package's types.
  plugins: [react(), dts({
    bundleTypes: true,
    entryRoot: "src",
    include: ["src"],
    exclude: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  })],
});
