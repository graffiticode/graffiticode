/** @type {import('tailwindcss').Config} */
export default {
  // preflight off: this is a published component — don't inject global CSS resets into
  // consumer apps (or the host page embedding the /form iframe).
  corePlugins: {
    preflight: false,
  },
  // Not the tests or the scorer's matching rules: they hold no markup, and their prose ("absolute"
  // tolerance, the shared case "table") would otherwise emit utility classes into the bundle.
  content: [
    "./src/**/*.{ts,tsx,html}",
    "./embed/**/*.{ts,tsx,html}",
    "!./src/**/*.test.ts",
    "!./src/scoring/matching.ts",
  ],
  theme: {
    extend: {},
  },
  plugins: [],
};
