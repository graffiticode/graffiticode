import { createHash } from "crypto";
import { NotFoundError, DecodeIdError, InvalidArgumentError } from "../errors/http.js";
import { admin } from "./firebase.js";
import { isLangId, isNonEmptyString } from "../util.js";

// Recursively sort object keys so serialization is independent of key order.
// Array order is preserved (it is semantically meaningful in the AST, e.g. an
// ADD node's operands). Scalars pass through untouched.
const canonicalize = value => {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        acc[key] = canonicalize(value[key]);
        return acc;
      }, {});
  }
  return value;
};

// The taskId must be stable for semantically identical tasks. Firestore does
// NOT preserve map-field key order — it returns keys lexicographically sorted —
// so a task's `code` round-trips with a different key order than it had at
// creation. Hashing the raw JSON.stringify({ lang, code }) was therefore
// order-sensitive and produced a *different* id for the same AST after a
// round-trip (breaking dedup: re-posting a stored task minted a new task
// instead of matching the original). Canonicalizing first makes the hash
// depend only on structure + values.
const createCodeHash = ({ lang, code }) =>
  createHash("sha256")
    .update(JSON.stringify(canonicalize({ lang, code })))
    .digest("hex");

const buildCheckAuth = () => ({ taskDoc, auth }) => {
  const acls = taskDoc.get("acls");
  if (!acls) {
    return;
  }
  if (acls.public) {
    return;
  }
  if (!auth) {
    throw new NotFoundError();
  }
  if (acls.uids[auth.uid]) {
    return;
  }
  throw new NotFoundError();
};

export const encodeId = ({ taskIds }) => {
  const idObj = { taskIds };
  return Buffer.from(JSON.stringify(idObj), "utf8").toString("base64url");
};

const decodeIdPart = id => {
  let taskIds;
  try {
    const idObj = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    taskIds = idObj.taskIds;
  } catch (err) {
    throw new DecodeIdError(`failed to decode firestore id ${id}: ${err.message}`);
  }
  if (!Array.isArray(taskIds) || taskIds.length < 1) {
    throw new DecodeIdError(`firestore id ${id} contains no taskIds`);
  }
  return taskIds;
};

const decodeId = id => {
  const idParts = id.split(/[ +]/g);
  const taskIds = idParts.reduce(
    (taskIds, idPart) => {
      const idPartTaskIds = decodeIdPart(idPart);
      taskIds.push(...idPartTaskIds);
      return taskIds;
    },
    []
  );
  return taskIds;
};

const appendIds = (id, ...otherIds) => {
  const taskIds = decodeId(id);
  otherIds.forEach(otherId => {
    const otherTaskIds = decodeId(otherId);
    taskIds.push(...otherTaskIds);
  });
  return encodeId({ taskIds });
};

// Replace only the final task, including when it shares an encoded id with
// earlier tasks. Keep the other id parts in their original order.
const replaceLastTask = (id, replacement) => {
  const parts = id.split(/[ +]/g);
  const remaining = decodeIdPart(parts.pop()).slice(0, -1);
  if (remaining.length) parts.push(encodeId({ taskIds: remaining }));
  return [...parts, replacement].join("+");
};

const normalizeTask = task => {
  if (isNonEmptyString(task.code)) {
    throw new InvalidArgumentError("task.code must be a pre-parsed object, not a source string");
  }
  if (!isLangId(task.lang)) {
    throw new InvalidArgumentError("task.lang must be a language id");
  }
  return task;
};

const buildTaskCreate = ({ db }) => async ({ task, auth, storageType = "memory" }) => {
  task = normalizeTask(task);
  const codeHash = createCodeHash(task);
  const codeHashRef = db.doc(`code-hashes/${codeHash}`);
  const codeHashDoc = await codeHashRef.get();
  let taskId;
  let taskRef;
  if (codeHashDoc.exists) {
    taskId = codeHashDoc.get("taskId");
    taskRef = db.doc(`tasks/${taskId}`);
    const taskUpdate = { count: admin.firestore.FieldValue.increment(1) };
    if (auth) {
      taskUpdate[`acls.uids.${auth.uid}`] = true;
    } else {
      taskUpdate["acls.public"] = true;
    }
    await taskRef.update(taskUpdate);
  } else {
    let acls;
    if (auth) {
      acls = { public: false, uids: { [auth.uid]: true } };
    } else {
      acls = { public: true, uids: {} };
    }
    const tasksCol = db.collection("tasks");
    const taskRef = await tasksCol.add({
      ...task,
      codeHash,
      count: 1,
      acls,
      storageType,
    });
    taskId = taskRef.id;
    await codeHashRef.set({ taskId });
  }
  return encodeId({ taskIds: [taskId] });
};

const buildTaskGet = ({ db }) => {
  const checkAuth = buildCheckAuth();
  return async ({ id, auth }) => {
    const taskIds = decodeId(id);
    const tasks = await Promise.all(
      taskIds.map(async taskId => {
        const taskRef = db.doc(`tasks/${taskId}`);
        const taskDoc = await taskRef.get();
        if (!taskDoc.exists) {
          throw new NotFoundError("taskId does not exist");
        }
        checkAuth({ taskDoc, auth });
        const lang = taskDoc.get("lang");
        const code = taskDoc.get("code");
        return { lang, code };
      })
    );
    return tasks;
  };
};

export const buildTaskStorer = () => {
  const db = admin.firestore();
  const create = buildTaskCreate({ db });
  const get = buildTaskGet({ db });
  return { create, get, appendIds, replaceLastTask };
};
