import { createHttpApp } from "@graffiticode/common/http";

import { buildApiKeysRouter } from "./api-keys.js";
import { buildGraffiticodeAuthenticator } from "./auth.js";
import { buildAuthenticateRouter } from "./authenticate.js";
import { buildCertsRouter } from "./certs.js";
import { buildInternalRouter } from "./internal.js";
import { buildLinkedEmailsRouter } from "./linked-emails.js";
import { buildOAuthRouter } from "./oauth.js";
import { buildOAuthFlowRouter } from "./oauth-flow.js";
import { buildOAuthLinksRouter } from "./oauth-links.js";
import { buildOAuthMigrationRouter } from "./oauth-migration.js";
import { buildOAuthTokensRouter } from "./oauth-tokens.js";
import { buildV1Router } from "./v1/index.js";

export const createHttpAuthApp = deps => {
  return createHttpApp(app => {
    app.use(buildGraffiticodeAuthenticator(deps));

    app.use("/api-keys", buildApiKeysRouter(deps));
    app.use("/authenticate", buildAuthenticateRouter(deps));
    app.use("/certs", buildCertsRouter(deps));
    app.use("/internal", buildInternalRouter(deps));
    app.use("/linked-emails", buildLinkedEmailsRouter(deps));
    app.use("/oauth", buildOAuthRouter(deps));
    app.use("/oauth-links", buildOAuthLinksRouter(deps));
    app.use("/oauth-tokens", buildOAuthTokensRouter(deps));
    app.use("/oauth-clients", buildOAuthFlowRouter(deps.oauthClientStorer, { route: "oauth-clients", internalAuth: deps.internalAuth }));
    app.use("/oauth-pending", buildOAuthFlowRouter(deps.oauthPendingStorer, { route: "oauth-pending", internalAuth: deps.internalAuth }));
    app.use("/oauth-codes", buildOAuthFlowRouter(deps.oauthCodeStorer, { route: "oauth-codes", internalAuth: deps.internalAuth }));
    app.use("/oauth-migration/v1", buildOAuthMigrationRouter(deps));
    app.use("/v1", buildV1Router(deps));
  });
};
