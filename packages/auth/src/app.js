import { OAuth2Client } from "google-auth-library";
import { buildActAsConfig } from "./act-as-config.js";
import { getAuth } from "./firebase.js";
import { buildInstallations } from "./installation-config.js";
import { buildInternalAuth } from "./middleware/internal-auth.js";
import { createHttpAuthApp } from "./routes/index.js";
import { createServices } from "./services/index.js";
import { createStorers } from "./storage/index.js";

export const createApp = () => {
  const firebaseAuth = getAuth();

  // @ts-expect-error TS-MIGRATE: callee ignores the argument; checkJs infers no parameters
  const storers = createStorers({ firebaseAuth });
  const services = createServices({ firebaseAuth, ...storers });
  // I5: the installation registry, refused at startup if invalid (null: none
  // configured, Graffiticode only, from the environment as before).
  const installations = buildInstallations(process.env);
  const internalAuth = buildInternalAuth({ installations });
  const actAs = buildActAsConfig(process.env, { OAuth2Client, installations });
  const app = createHttpAuthApp({ firebaseAuth, ...storers, ...services, actAs, internalAuth });
  return { ...storers, ...services, installations, app };
};
