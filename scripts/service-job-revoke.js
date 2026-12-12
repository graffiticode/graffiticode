#!/usr/bin/env node
// Installation-wide revocation of service-job grants: an operator's act
// (owner's decision, 2026-12-11). The owner, or a human operator the owner
// names, runs it with their own application-default credentials, on the
// owner's approval. No frontend or worker has a revocation endpoint.
//
//   node scripts/service-job-revoke.js preview <installation> --cutoff <ISO> --operator <email>
//   node scripts/service-job-revoke.js revoke <installation> --cutoff <ISO> \
//     --expect-previous <ISO|none> --reason <text> --operator <email> [--act-id <uuid>]
//   [--project <id>] (default graffiticode)
//
// Preview first: it shows the current cutoff, the new one, and counts of the
// installation's issuance records, and prints the revoke command to run.
// Revoke advances the cutoff only forward and records the audit event in the
// same transaction. Every issuance record created at or before the cutoff is
// then refused at its next exchange, renewal or reauthorization. A revoke
// prints its act id first: if the answer is lost, rerun with --act-id and the
// same arguments, and a committed act answers `replayed: true`.
//
// The rules are in scripts/lib/service-job-revoke.js; the transaction in
// @graffiticode/auth/service-job-revocations (build auth first).

import { execFileSync } from "node:child_process";
import gax from "google-gax";
import firestore from "@google-cloud/firestore";
import { createOperatorRevocations } from "@graffiticode/auth/service-job-revocations";
import { RevokeRefused, createAuthClient, parse, run } from "./lib/service-job-revoke.js";

const { GoogleAuth } = gax;
const { Firestore } = firestore;

const ROOT = new URL("..", import.meta.url).pathname;

const gcloudAccount = () => execFileSync("gcloud", ["config", "get-value", "account"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const main = async () => {
  if (process.env.FIRESTORE_EMULATOR_HOST) throw new RevokeRefused("emulator-set", "FIRESTORE_EMULATOR_HOST is set: this tool acts on the real project only; unset it");
  const opts = parse(process.argv.slice(2));
  const out = await run(opts, {
    root: ROOT,
    auth: createAuthClient({ GoogleAuth, projectId: opts.project }),
    Firestore,
    projectId: opts.project,
    createActs: db => createOperatorRevocations({ db }),
    fetch: globalThis.fetch,
    gcloudAccount,
    onActId: actId => console.error(`act ${actId} (to retry: --act-id ${actId})`),
  });
  console.log(JSON.stringify(out, null, 2));
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  main().catch(err => {
    console.error(err instanceof RevokeRefused || typeof err?.reason === "string" ? `refused (${err.reason}): ${err.message}` : err.message);
    process.exitCode = 1;
  });
}
