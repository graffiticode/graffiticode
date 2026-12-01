// #503: a transaction the server closed under the client is run again, as the
// SDK runs again one that expired. Nothing else is retried here.
import { isClosedTransaction, runTransaction, CLOSED_TRANSACTION_ATTEMPTS } from "./firestore.js";

const closed = () => Object.assign(new Error("3 INVALID_ARGUMENT: Transaction is invalid or closed."), { code: 3 });
const expired = () => Object.assign(new Error("3 INVALID_ARGUMENT: The referenced transaction has expired or is no longer valid."), { code: 3 });

// A db whose runTransaction fails with `errors` in turn, then runs the update.
const failing = (errors: Error[]) => {
  let calls = 0;
  return {
    get calls() { return calls; },
    async runTransaction(update: (tx: unknown) => unknown) {
      calls++;
      const err = errors.shift();
      if (err) throw err;
      return update({});
    },
  };
};

describe("closed transactions (#503)", () => {
  it("recognises the emulator's closed transaction and production's expired one, nothing else", () => {
    expect(isClosedTransaction(closed())).toBe(true);
    expect(isClosedTransaction(expired())).toBe(true);
    expect(isClosedTransaction(Object.assign(new Error("3 INVALID_ARGUMENT: bad field path"), { code: 3 }))).toBe(false);
    expect(isClosedTransaction(Object.assign(new Error("10 ABORTED: Transaction lock timeout."), { code: 10 }))).toBe(false);
    expect(isClosedTransaction(new Error("Transaction is invalid or closed"))).toBe(false); // no code: not from the server
    expect(isClosedTransaction(undefined)).toBe(false);
  });

  it("runs the whole transaction again, and returns what the rerun decided", async () => {
    const db = failing([closed(), expired()]);
    let runs = 0;
    expect(await runTransaction(db, async () => { runs++; return "decided"; })).toBe("decided");
    expect(db.calls).toBe(3);
    expect(runs).toBe(1);
  });

  it("gives up after a bounded number of attempts, with the error", async () => {
    const db = failing(Array.from({ length: CLOSED_TRANSACTION_ATTEMPTS + 1 }, closed));
    await expect(runTransaction(db, async () => "never")).rejects.toMatchObject({ code: 3 });
    expect(db.calls).toBe(CLOSED_TRANSACTION_ATTEMPTS);
  });

  it("never retries any other failure, including the update's own refusals", async () => {
    for (const err of [Object.assign(new Error("3 INVALID_ARGUMENT: bad"), { code: 3 }), Object.assign(new Error("7 PERMISSION_DENIED"), { code: 7 }), new Error("run 1 may not record the outcome")]) {
      const db = failing([err]);
      await expect(runTransaction(db, async () => "never")).rejects.toBe(err);
      expect(db.calls).toBe(1);
    }
  });
});
