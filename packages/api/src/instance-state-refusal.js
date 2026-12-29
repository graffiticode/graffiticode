import { statusFor } from "@graffiticode/common/failures";
import { HttpError } from "./errors/http.js";

// An instance-state refusal (form-state plan Phase 3): its registered reason
// (common/failures) decides its status and category. Its message never holds
// a snapshot's or a state's contents.
/** @param {string} reason @param {string} message */
export const stateRefusal = (reason, message) =>
  new HttpError({ code: statusFor(reason), message: `Error: ${message}`, reason });
