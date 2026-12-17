// The canary's check names that release completion depends on (#634). Shared by scripts/lib/canary.js, which records
// them, and completion.js, which requires them.
export const BASELINE_CHECK = "owner permissions baseline recorded";
export const END_EQUALS_START = "owner permissions at end equal start";
export const RESTORE_CHECKS = ["denied final stage: permissions restored", "revocation probe: permissions restored"];
// A release-triggered canary passes only if every one of these ran and passed: both narrowings, both restores, the
// baseline recorded before them and the end read equal to it. They are the names a passing run records
// (scripts/lib/canary.js; scripts/test/canary.test.js checks it): the revocation probe reports its outcomes as
// "revocation probe: ..." and records plain "revocation probe" only when it throws.
export const REQUIRED_CHECKS = [
  BASELINE_CHECK,
  "denied final stage",
  "revocation probe: replay after narrowing",
  "revocation probe: minted, then narrowed",
  ...RESTORE_CHECKS,
  END_EQUALS_START,
];
