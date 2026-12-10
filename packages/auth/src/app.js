import { OAuth2Client } from "google-auth-library";
import { buildActAsConfig } from "./act-as-config.js";
import { getAuth } from "./firebase.js";
import { buildInstallations } from "./installation-config.js";
import { buildInternalAuth } from "./middleware/internal-auth.js";
import { createHttpAuthApp } from "./routes/index.js";
import { createServices } from "./services/index.js";
import { buildServiceJobConfig } from "./service-job/config.js";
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
  // M1/W6: auth-issued service-job grants (null, answering 503, until
  // SERVICE_JOB_GRANT_KEY and the registry are both present).
  const serviceJob = buildServiceJobConfig(process.env, {
    OAuth2Client,
    installations,
    authService: services.authService,
    firebaseAuth,
    apiKeyStorer: storers.apiKeyStorer,
    refreshTokenStorer: storers.refreshTokenStorer,
  });
  const app = createHttpAuthApp({ firebaseAuth, ...storers, ...services, actAs, serviceJob, internalAuth });
  return { ...storers, ...services, installations, app };
};
