// C5c (docs/c5-l0013-commands-plan.md, "C5c IAM handoff, at D4"): both L0013
// runtime accounts lose roles/storage.objectAdmin on the old thumbnails
// bucket, graffiticode.appspot.com, in one etag-protected change, and neither
// may hold any role on either thumbnails bucket afterwards.
export const OLD_BUCKET = "graffiticode.appspot.com";
export const NEW_BUCKET = "graffiticode-thumbnails";
export const L0013_ACCOUNTS = [
  "serviceAccount:l0013-run@graffiticode.iam.gserviceaccount.com",
  "serviceAccount:l0013r-run@graffiticode.iam.gserviceaccount.com",
];
export const REMOVED_ROLE = "roles/storage.objectAdmin";

// The edit: exactly the two accounts out of objectAdmin's binding. Refuses a
// policy that doesn't hold them there (already applied, or changed since it
// was reviewed), one where they hold any other role, and any conditional
// binding. Other members of the binding are kept; an emptied binding is
// dropped. The etag is kept, so set-iam-policy fails if the policy changed
// since it was read.
export const removeOldBucketGrants = policy => {
  if (!policy?.etag) throw new Error("the policy has no etag: read it with get-iam-policy --format=json");
  const bindings = policy.bindings ?? [];
  if (bindings.some(b => b.condition)) throw new Error("a conditional binding: review by hand");
  const target = bindings.filter(b => b.role === REMOVED_ROLE);
  if (target.length !== 1) throw new Error(`expected one ${REMOVED_ROLE} binding, found ${target.length}`);
  const missing = L0013_ACCOUNTS.filter(m => !target[0].members.includes(m));
  if (missing.length) throw new Error(`${REMOVED_ROLE} doesn't name ${missing.join(", ")}: already applied, or changed since review`);
  const elsewhere = bindings.filter(b => b.role !== REMOVED_ROLE && b.members.some(m => L0013_ACCOUNTS.includes(m)));
  if (elsewhere.length) throw new Error(`an L0013 account also holds ${elsewhere.map(b => b.role).join(", ")}: review by hand`);
  const next = bindings
    .map(b => (b.role === REMOVED_ROLE ? { ...b, members: b.members.filter(m => !L0013_ACCOUNTS.includes(m)) } : b))
    .filter(b => b.members.length > 0);
  return { ...policy, bindings: next };
};

// The check, on both buckets' policies as read back after the change. It is
// evidence, so it needs exactly the two expected readbacks, each shaped like a
// get-iam-policy answer (an etag, and a non-empty list of bindings, each with a
// role and a non-empty list of members); anything missing, extra or malformed
// fails rather than passing as "names neither account". Then: no binding names
// either account, and no conditional binding anywhere.
export const policyShapeProblems = (bucket, policy) => {
  if (policy === null || typeof policy !== "object" || Array.isArray(policy)) return [`${bucket}: the readback is not a policy object`];
  const problems = [];
  if (typeof policy.etag !== "string" || policy.etag === "") problems.push(`${bucket}: the readback has no etag`);
  if (!Array.isArray(policy.bindings) || policy.bindings.length === 0) return [...problems, `${bucket}: the readback has no bindings`];
  policy.bindings.forEach((b, i) => {
    if (b === null || typeof b !== "object" || Array.isArray(b)) return problems.push(`${bucket}: binding ${i} is not an object`);
    if (typeof b.role !== "string" || !b.role.startsWith("roles/")) problems.push(`${bucket}: binding ${i} has no role`);
    if (!Array.isArray(b.members) || b.members.length === 0 || b.members.some(m => typeof m !== "string" || m === "")) {
      problems.push(`${bucket}: binding ${i} has no valid members`);
    }
  });
  return problems;
};

export const grantsCheck = policies => {
  const expected = [OLD_BUCKET, NEW_BUCKET];
  if (policies === null || typeof policies !== "object" || Array.isArray(policies)) {
    return { ok: false, buckets: [], problems: ["no bucket readbacks"] };
  }
  const given = Object.keys(policies);
  const problems = [
    ...expected.filter(b => !given.includes(b)).map(b => `${b}: no readback`),
    ...given.filter(b => !expected.includes(b)).map(b => `${b}: not a thumbnails bucket`),
  ];
  for (const bucket of expected.filter(b => given.includes(b))) {
    const policy = policies[bucket];
    const shape = policyShapeProblems(bucket, policy);
    problems.push(...shape);
    if (shape.length) continue;
    for (const b of policy.bindings) {
      if (b.condition) problems.push(`${bucket}: a conditional binding for ${b.role}`);
      for (const m of b.members.filter(x => L0013_ACCOUNTS.includes(x))) problems.push(`${bucket}: ${m} holds ${b.role}`);
    }
  }
  return { ok: problems.length === 0, buckets: given, problems };
};
