// The canary's check names that release completion depends on (#634). Shared by scripts/lib/canary.js, which records
// them, and completion.js, which requires them.
export const BASELINE_CHECK = "owner permissions baseline recorded";
export const END_EQUALS_START = "owner permissions at end equal start";
export const RESTORE_CHECKS = ["denied final stage: permissions restored", "revocation probe: permissions restored"];
// A release-triggered canary passes only if every one of these ran and passed: both narrowings, both restores, the
// baseline recorded before them and the end read equal to it.
export const REQUIRED_CHECKS = [BASELINE_CHECK, "denied final stage", "revocation probe", ...RESTORE_CHECKS, END_EQUALS_START];
