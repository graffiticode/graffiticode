// SPDX-License-Identifier: MIT

//! The language server for L0000, and for any dialect built on it: [`serve`] runs one for a
//! [`Dialect`] and its lexicon.
//!
//! | route | |
//! |---|---|
//! | `GET /` | health check |
//! | `POST /compile` | `{ code, data, config }` → `{ data, errors }` (and `cache: false` for a language whose output expires); with `"form": "model"`, `{ model, errors }` instead |
//! | `POST /interpret` | `{ model, input, mode, config }` → `{ data, errors }`, as `/compile` answers |
//! | `POST /preflight` | the gateway only: a stage's manifest, without running anything |
//! | `GET /form` | the embeddable View bundle |
//! | `GET /lexicon.json` | the lexicon |
//! | anything else | a file from the static directory |
//!
//! Everything is public. `/compile` verifies a token when one is sent, to learn who is
//! compiling, but does not require one.

pub mod auth;
pub mod form_page;
pub mod gateway;
pub mod pool;

use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, FromRequest, RawQuery, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, HOST, HeaderName, HeaderValue, RETRY_AFTER};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
/// For a child language's own clients (ISOLATE-01): build them with `egress::client_builder()`.
pub use graffiticode_l0000::egress;
use graffiticode_l0000::memory::{Allowance, Grant, Lease, Memory, Short};
use graffiticode_l0000::policy_client::{HttpPolicyClient, MetadataIdTokens, PREVIEW_CONTEXT_HEADER};
use graffiticode_l0000::public_error;
use graffiticode_l0000::schema::HttpSchemas;
use graffiticode_l0000::{
    Compilation, Compiler, Diagnostic, Dialect, Identity, Keyring, Lexicon, Mode, Model, ModelKind, Recorded,
    RevisionIdentity,
};
use serde_json::{Value, json};
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;

use crate::auth::{AuthService, TokenVerifier, token_from_request};
use crate::gateway::{GatewayVerifier, GoogleGateways, canonical_lang};
use crate::pool::{Budget, Pool};

/// The most a request's body may be on the wire.
const BODY_LIMIT: usize = 50 * 1024 * 1024;
/// The most reading a request's JSON may allocate, apart from the body itself. JSON can take
/// far more memory read than written (`[0,0,…]` takes 16 times its text), so this is kept as it
/// is read: a body within the wire limit can still be refused for what its value would take.
pub const REQUEST_ROOM: usize = 128 * 1024 * 1024;
/// The most an answer may take: its JSON value and its text, which is all that is left of it
/// while it is sent.
pub const RESPONSE_ROOM: usize = 192 * 1024 * 1024;
/// What an answer's envelope takes beside its data and the parts counted for it
/// ([`envelope_parts`]): its object, its cache class, its revision, a stage's `resume`.
const ENVELOPE_ROOM: usize = 64 * 1024;
/// How much of an answer is given to the connection at a time. The rest stays leased until it
/// is taken; what the connection holds beyond it is no more than its write buffer.
const RESPONSE_CHUNK: usize = 64 * 1024;
const MISSING_PARAMETERS: &str = "Missing required parameters: code and data";

#[derive(Clone)]
pub struct AppState {
    pub compiler: Compiler,
    pub verifier: Arc<dyn TokenVerifier>,
    /// Who may preflight, and, for a dialect whose system sessions are gateway-only, whose
    /// compiles may open one.
    pub gateways: Arc<dyn GatewayVerifier>,
    /// `SYSTEM_PREVIEW_DIRECT=1` (exactly `"1"`): a gateway-only dialect lets any compile with
    /// no connection open a system session. For a rollout window only.
    pub system_preview_direct: bool,
    /// The Cloud Run revision this server runs as, reported to the gateway for a planned stage.
    pub revision: Option<String>,
    /// The most a request's JSON, and what the kernel makes of it, may take: [`REQUEST_ROOM`].
    pub request_room: usize,
    /// The memory requests share ([`pool`]).
    pub pool: Arc<Pool>,
    /// The language's lexicon, as the JSON document served at `/lexicon.json`.
    pub lexicon: Arc<str>,
}

/// How `/form` may be cached. The View's `index.html` names the content-hashed bundle it loads,
/// so a cached copy keeps every visitor on the previous build.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum FormCaching {
    /// No `Cache-Control`.
    #[default]
    Unset,
    /// `Cache-Control: no-cache`.
    NoCache,
    /// `no-store, no-cache, must-revalidate`, and `no-store` in `CDN-Cache-Control` and
    /// `Cloudflare-CDN-Cache-Control`, which a CDN honours ahead of `Cache-Control`.
    NoStore,
}

/// A language's HTTP caching where it differs from the default, matching its TypeScript server
/// (docs/graffiticode-interpreter-plan.md, P4), so switching a language's routing between the two
/// changes no response header.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HttpCaching {
    pub form: FormCaching,
    /// Files under `/assets/` carry a content hash in their names: a served one is
    /// `public, max-age=31536000, immutable`. A miss is never marked.
    pub immutable_assets: bool,
}

/// `static_dir` holds the public assets (`schema.json`, `spec.html`, `instructions.md`, …) and
/// the View bundle, whose `index.html` is `/form`.
pub fn app(state: AppState, static_dir: impl Into<PathBuf>) -> Router {
    app_with(state, static_dir, HttpCaching::default())
}

/// [`app`], with a language's own HTTP caching.
pub fn app_with(state: AppState, static_dir: impl Into<PathBuf>, caching: HttpCaching) -> Router {
    let static_dir = static_dir.into();
    Router::new()
        .route("/compile", post(compile))
        .route("/interpret", post(interpret))
        .route("/preflight", post(preflight))
        .route_layer(middleware::from_fn_with_state(state.clone(), metered))
        .route("/", get(|| async { "OK" }))
        .route_service("/form", ServeFile::new(static_dir.join("index.html")))
        .route("/lexicon.json", get(lexicon))
        .route("/egress", get(egress_status))
        .route(form_page::REPORT_PATH, post(form_page::report).layer(DefaultBodyLimit::max(form_page::REPORT_LIMIT)))
        .fallback_service(ServeDir::new(static_dir).append_index_html_on_directories(false))
        .with_state(state)
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        // Lets the /form bundle load inside COEP-isolated hosts (widget iframes). Without it
        // the browser blocks the frame.
        .layer(SetResponseHeaderLayer::overriding(
            HeaderName::from_static("cross-origin-resource-policy"),
            HeaderValue::from_static("cross-origin"),
        ))
        .layer(middleware::from_fn_with_state(caching, http_caching))
        .layer(middleware::from_fn(form_page::form_page_headers))
        .layer(CorsLayer::permissive())
        .layer(middleware::from_fn(require_https))
        .layer(TraceLayer::new_for_http())
}

/// A request that reads a body and compiles leases its memory from the instance's pool
/// ([`pool`]) as it goes, and holds what its answer takes until the answer has been sent, or
/// the request dropped. One the pool hasn't the memory for waits for it, in order, and is run
/// again; one still waiting at [`pool::WAIT`] is refused by its handler ([`busy`]), to be
/// retried.
async fn metered(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let budget = Budget::new(&state.pool);
    request.extensions_mut().insert(budget.clone());
    let response = next.run(request).await;
    let (parts, body) = response.into_parts();
    // Every answer here is one buffer (`Full`): taking it copies nothing.
    let Ok(text) = axum::body::to_bytes(body, usize::MAX).await else {
        return busy("its answer couldn't be taken");
    };
    // All that is still allocated is the answer.
    budget.settle(text.len());
    Response::from_parts(parts, Body::new(Held { text, sent: 0, _budget: budget }))
}

/// An answer, given to the connection a [`RESPONSE_CHUNK`] at a time, each a copy, so its text
/// is freed, and its lease given back, once the last is taken: when the answer is sent, or
/// the connection dropped.
struct Held {
    text: Bytes,
    sent: usize,
    _budget: Arc<Budget>,
}

impl http_body::Body for Held {
    type Data = Bytes;
    type Error = std::convert::Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
    ) -> Poll<Option<Result<http_body::Frame<Bytes>, Self::Error>>> {
        let from = self.sent;
        if from == self.text.len() {
            return Poll::Ready(None);
        }
        let to = self.text.len().min(from + RESPONSE_CHUNK);
        self.sent = to;
        Poll::Ready(Some(Ok(http_body::Frame::data(Bytes::copy_from_slice(&self.text[from..to])))))
    }

    fn is_end_stream(&self) -> bool {
        self.sent == self.text.len()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        http_body::SizeHint::with_exact((self.text.len() - self.sent) as u64)
    }
}

/// The instance hasn't the memory for the request now. Cloud Run doesn't send it elsewhere: the
/// caller retries.
fn busy(during: &str) -> Response {
    tracing::debug!(during, "refused for memory");
    let message = "The language server is busy; retry shortly.".to_owned();
    let error = json!({ "status": "error", "error": refusal_error(503, message, "unavailable") });
    let headers = [(RETRY_AFTER, "1"), (CACHE_CONTROL, "no-store")];
    (StatusCode::SERVICE_UNAVAILABLE, headers, Json(error)).into_response()
}

/// The language's caching for `/form` and `/assets/` (see [`HttpCaching`]).
async fn http_caching(State(caching): State<HttpCaching>, request: Request, next: Next) -> Response {
    let path = request.uri().path().to_owned();
    let mut response = next.run(request).await;
    let served = response.status().is_success();
    let headers = response.headers_mut();
    if path == "/form" {
        match caching.form {
            FormCaching::Unset => {}
            FormCaching::NoCache => {
                headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            }
            FormCaching::NoStore => {
                headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store, no-cache, must-revalidate"));
                headers.insert(HeaderName::from_static("cdn-cache-control"), HeaderValue::from_static("no-store"));
                headers.insert(
                    HeaderName::from_static("cloudflare-cdn-cache-control"),
                    HeaderValue::from_static("no-store"),
                );
            }
        }
    } else if caching.immutable_assets && path.starts_with("/assets/") && served {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    }
    if served && is_static_path(&path) {
        express_static_defaults(headers);
    }
    response
}

/// The paths served from the static directory (the form, the lexicon, and every public file),
/// as opposed to the routes that compute an answer.
fn is_static_path(path: &str) -> bool {
    !matches!(path, "/" | "/compile" | "/interpret" | "/preflight" | "/egress" | form_page::REPORT_PATH)
}

/// What Express's `express.static` and `res.sendFile` add to a file they serve, so a language's
/// switch from its TypeScript server changes no response header (P4, found by the parity gate):
/// `Cache-Control: public, max-age=0` unless something already set one, and `charset=UTF-8` on a
/// text type that names none.
fn express_static_defaults(headers: &mut HeaderMap) {
    if !headers.contains_key(CACHE_CONTROL) {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("public, max-age=0"));
    }
    let Some(content_type) = headers.get(CONTENT_TYPE).and_then(|value| value.to_str().ok()) else {
        return;
    };
    let essence = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    let textual =
        essence.starts_with("text/") || matches!(essence.as_str(), "application/json" | "application/javascript");
    if textual
        && !content_type.to_ascii_lowercase().contains("charset=")
        && let Ok(value) = HeaderValue::from_str(&format!("{essence}; charset=UTF-8"))
    {
        headers.insert(CONTENT_TYPE, value);
    }
}

/// Behind a proxy that terminated plain HTTP, send the caller to HTTPS. Only a proxy sets
/// `X-Forwarded-Proto`, so local requests pass through.
async fn require_https(request: Request, next: Next) -> Response {
    match https_location(request.headers(), request.uri()) {
        Some(location) => Redirect::temporary(&location).into_response(),
        None => next.run(request).await,
    }
}

fn https_location(headers: &HeaderMap, uri: &Uri) -> Option<String> {
    let header = |name: HeaderName| headers.get(name)?.to_str().ok();
    let proto = header(HeaderName::from_static("x-forwarded-proto"))?;
    let host = header(HOST)?;
    (proto != "https" && !host.starts_with("localhost"))
        .then(|| format!("https://{host}{}", uri.path_and_query().map_or("/", |path| path.as_str())))
}

/// ISOLATE-01: whether outbound HTTP goes through the egress proxy, in the shape the Node
/// helper's `/egress` reports. Every client is built by `egress::client_builder()` (CI's
/// check-egress-clients refuses any other), so a proxy in the environment means it's used.
/// The deploy CLI's candidate check reads it for a service with a network block.
async fn egress_status(State(state): State<AppState>) -> Json<Value> {
    let mut report = egress_report(&egress::EgressEnv::from_env());
    // A language's own configuration, when it reports any (Dialect::status).
    if let Some(status) = state.compiler.dialect_status() {
        report["language"] = status;
    }
    Json(report)
}

/// What `/egress` reports for an environment.
pub fn egress_report(env: &egress::EgressEnv) -> Value {
    let by = |var: &str| env.proxy.as_ref().filter(|(_, from)| *from == var).map(|(url, _)| url.clone());
    json!({
        "installed": env.proxy.is_some(),
        "httpsProxy": by("HTTPS_PROXY"),
        "httpProxy": by("HTTP_PROXY"),
        "noProxy": env.proxy.as_ref().map(|_| egress::METADATA_HOSTS),
    })
}

async fn lexicon(State(state): State<AppState>) -> impl IntoResponse {
    ([(CONTENT_TYPE, "application/json")], state.lexicon.to_string())
}

/// The caller's verified identity, from the request's token (query, body or header) and the
/// gateway's fields, or the 401 to answer.
async fn request_identity(
    state: &AppState,
    uri: &Uri,
    query: Option<&str>,
    headers: &HeaderMap,
    body: &Value,
    memory: &Memory,
) -> Result<Identity, Box<Response>> {
    let access_token = query.and_then(|query| query_param(query, "access_token"));
    let token = token_from_request(access_token.as_deref(), body, headers);
    // The uid comes only from the verified token, never from the body.
    let uid = match &token {
        Some(token) => match state.verifier.verify(token).await {
            Ok(context) => context.uid,
            // The auth service couldn't judge the token: retryable, not a refusal.
            Err(err) if err.unavailable => {
                tracing::warn!(%uri, error = %err, "token not verified: auth service unavailable");
                let error = json!({ "status": "error", "error": refusal_error(503, err.to_string(), "unavailable") });
                return Err(Box::new((StatusCode::SERVICE_UNAVAILABLE, Json(error)).into_response()));
            }
            Err(err) => {
                tracing::debug!(%uri, error = %err, "token rejected");
                let error = json!({ "status": "error", "error": refusal_error(401, err.to_string(), "bad-token") });
                return Err(Box::new((StatusCode::UNAUTHORIZED, Json(error)).into_response()));
            }
        },
        None => None,
    };
    let field = |name: &str| body.get(name).and_then(Value::as_str).map(str::to_owned);
    let connection_id = field("connectionId");
    let system_session_permitted = system_session_permitted(state, headers, connection_id.as_deref()).await;
    Ok(Identity {
        system_session_permitted,
        // I3p: the gateway's preview context, from its header and only for a compile permitted a
        // system session (for L0176, a verified gateway's); never from the body. Policy verifies
        // it.
        preview_context: if system_session_permitted { preview_context(headers) } else { None },
        // Policy re-verifies the user token, so it is forwarded only alongside a verified uid.
        user_token: uid.as_ref().and(token),
        uid,
        // The connection is the caller's selection, checked by policy. The invocation token and
        // stage come from the gateway; policy verifies the token, so a forged one only gets
        // the compile refused.
        connection_id,
        invocation_token: field("invocationToken"),
        stage: field("stage"),
        // The admitted plan, from the gateway; policy verifies it.
        admission_token: field("admissionToken"),
        // Read only by `/interpret`'s `start` (B5); every other route runs without one.
        command_session: None,
        memory: memory.clone(),
    })
}

/// The gateway's preview context header, if it sent a non-empty one.
fn preview_context(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(PREVIEW_CONTEXT_HEADER)?.to_str().ok()?.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

/// Whether this compile may open a system session. A compile with a connection never uses one.
/// For a gateway-only dialect, only when `X-Caller-Identity` verifies as a gateway's (the
/// verifier `/preflight` uses) or `SYSTEM_PREVIEW_DIRECT=1`: a missing, forged, expired or
/// wrong-audience token is just "not permitted", and the compile still runs. Nothing in the
/// body counts. Any other dialect is not gated, and nothing is verified for it.
async fn system_session_permitted(state: &AppState, headers: &HeaderMap, connection_id: Option<&str>) -> bool {
    if connection_id.is_some_and(|id| !id.is_empty()) {
        return false;
    }
    if !state.compiler.system_sessions_gateway_only() || state.system_preview_direct {
        return true;
    }
    state.gateways.verify(headers).await.is_ok()
}

async fn compile(
    State(state): State<AppState>,
    uri: Uri,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: JsonBody,
) -> Response {
    let (memory, budget) = (body.memory(), body.budget());
    let parts = [&[("code", CODE), ("data", DATA), ("config", CONFIG)], IDENTITY].concat();
    let body = match body.read_waiting(state.request_room, &parts).await {
        Ok(body) => body,
        Err(BodyError::TooLarge) => return too_large(),
        Err(BodyError::Busy) => return busy("reading its body"),
        Err(BodyError::NotJson) => return bad_request(MISSING_PARAMETERS),
    };
    // What the request and what is made of it hold, until the answer is made.
    let read = budget.as_ref().map_or(0, |budget| budget.leased());
    let identity = match request_identity(&state, &uri, query.as_deref(), &headers, &body, &memory).await {
        Ok(identity) => identity,
        Err(response) => return *response,
    };
    let (code, data) = (&body["code"], &body["data"]);
    if is_absent(code) || is_absent(data) {
        return bad_request(MISSING_PARAMETERS);
    }
    // The model form (B1), only when asked for: the program compiles on its own, to a model the
    // interpreter evaluates later. Nothing runs that could act, so no identity is needed.
    match body.get("form") {
        None | Some(Value::Null) => {}
        Some(Value::String(form)) if form == "model" => {
            let model = loop {
                let model = state.compiler.model_within(code, &body["config"], memory.clone()).await;
                // Its payload or its errors, made as it was compiled, are counted now and kept
                // counted until its answer is made.
                let made = match &model {
                    Ok(model) => {
                        let (ModelKind::Value(payload) | ModelKind::Plan(payload)) = &model.kind;
                        graffiticode_l0000::json_weight(payload)
                    }
                    Err(errors) => weigh_each(errors),
                };
                count(budget.as_ref(), read, made);
                match again(budget.as_ref(), read, false, model).await {
                    Attempt::Done(model) => break model,
                    Attempt::Again => continue,
                    Attempt::Busy => return busy("compiling its model"),
                }
            };
            // The revision that compiled it, which the API keys its stage cache by (B3).
            let revised = |mut envelope: Value| {
                envelope["revision"] = json!(state.revision);
                envelope
            };
            // Its JSON's copy of the payload, and its digest's text.
            let size = match &model {
                Ok(model) => {
                    let (ModelKind::Value(payload) | ModelKind::Plan(payload)) = &model.kind;
                    let weight = graffiticode_l0000::json_weight(payload);
                    weight.saturating_add(graffiticode_l0000::json_text_len(payload).saturating_mul(3))
                }
                Err(errors) => weigh_each(errors),
            };
            let make = || {
                revised(match model {
                    Ok(model) => json!({ "model": model.to_json(), "errors": [] }),
                    Err(errors) => json!({ "model": null, "errors": errors }),
                })
            };
            let text = match answer(budget.as_ref(), size, make).await {
                Ok(text) => text,
                Err(Short::Busy) => return busy("answering its model"),
                Err(Short::TooLarge) => {
                    let instead = revised(json!({ "model": null, "errors": [too_large_output()] }));
                    graffiticode_l0000::json_text(&instead)
                }
            };
            return json_answer(text);
        }
        Some(_) => return bad_request("form must be \"model\" when given"),
    }
    let planned = identity.admission_token.is_some();
    let compiled = loop {
        let compiled = state.compiler.compile(code, data, &body["config"], identity.clone()).await;
        count_errors(budget.as_ref(), read, &compiled);
        match again(budget.as_ref(), read, acted(&compiled), compiled).await {
            Attempt::Done(compiled) => break compiled,
            Attempt::Again => continue,
            Attempt::Busy => return busy("compiling"),
        }
    };
    envelope_response(&state, compiled, planned, budget.as_ref(), read).await
}

/// The interpreter pass (B1): a model this language produced, evaluated against `input`, the
/// previous stage's resolved data, in `mode`. It answers in `/compile`'s envelope. Nothing calls
/// it until a language is declared in the interpreter manifest and turned on in the API.
async fn interpret(
    State(state): State<AppState>,
    uri: Uri,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: JsonBody,
) -> Response {
    let parts = [
        &[
            ("model", MODEL),
            ("input", DATA),
            ("config", CONFIG),
            ("recorded", RECORDED),
            ("state", STATE),
            ("changes", CHANGES),
            ("derived", DERIVED),
        ],
        IDENTITY,
    ]
    .concat();
    let (memory, budget) = (body.memory(), body.budget());
    let body = match body.read_waiting(state.request_room, &parts).await {
        Ok(body) => body,
        Err(BodyError::TooLarge) => return too_large(),
        Err(BodyError::Busy) => return busy("reading its body"),
        Err(BodyError::NotJson) => return bad_request("Missing required parameters: model and input"),
    };
    let read = budget.as_ref().map_or(0, |budget| budget.leased());
    let identity = match request_identity(&state, &uri, query.as_deref(), &headers, &body, &memory).await {
        Ok(identity) => identity,
        Err(response) => return *response,
    };
    // The operation decides what the request must carry: `apply` takes no input (form-state
    // §3.4), every other operation needs one.
    let operation = body.get("operation").and_then(Value::as_str).unwrap_or("get");
    if operation == "apply" {
        return apply(&state, &body, budget.as_ref(), read, &memory).await;
    }
    if is_absent(&body["model"]) || body.get("input").is_none() {
        return bad_request("Missing required parameters: model and input");
    }
    if body.get("changes").is_some() || body.get("derived").is_some() {
        return bad_request("only an apply takes changes or derived values");
    }
    let model = match Model::from_json(&body["model"]) {
        Ok(model) => model,
        Err(message) => return bad_request(&message),
    };
    let mode = match Mode::from_json(body.get("mode").unwrap_or(&Value::Null)) {
        Ok(mode) => mode,
        Err(message) => return bad_request(&message),
    };
    // B6: a stage's recorded occurrences, for a repair's `start` or a `materialize`.
    let recorded = match body.get("recorded") {
        None | Some(Value::Null) => None,
        Some(json) => match Recorded::from_json(json) {
            Ok(recorded) => Some(recorded),
            Err(message) => return bad_request(&message),
        },
    };
    // `get` (the default) reads; `start` runs the model as a command's stage, under the command
    // session the gateway obtained from policy for it (B5 §6 step 3), answering the recorded
    // occurrences a repair gives it from their records (B6, decision 7a); `materialize`
    // rebuilds a stage from its records alone, acting on nothing (B6, decision 6). A
    // materialization runs with no identity: no user, connection or session reaches it.
    // An instance's state (form-state §3.5): only a read presents one.
    let instance = match body.get("state") {
        None | Some(Value::Null) => None,
        Some(state) if operation == "get" && state.is_object() => Some(state),
        Some(_) if operation == "get" => return bad_request("state must be an object"),
        Some(_) => return bad_request("only a read or an apply takes a state"),
    };
    match operation {
        "get" if recorded.is_some() => return bad_request("a read takes no recorded occurrences"),
        "materialize" if recorded.is_none() => {
            return bad_request("materialize needs the stage's recorded occurrences");
        }
        "get" | "start" | "materialize" => {}
        _ => return bad_request("operation must be \"get\", \"start\", \"materialize\" or \"apply\""),
    }
    let (input, config) = (&body["input"], &body["config"]);
    let interpreted = loop {
        let (identity, recorded) = (identity.clone(), recorded.clone());
        let interpreted = match (operation, recorded) {
            ("start", recorded) => {
                let command_session = body.get("commandSession").and_then(Value::as_str).map(str::to_owned);
                let identity = Identity { command_session, ..identity };
                state.compiler.start_with(&model, input, config, identity, recorded).await
            }
            ("materialize", Some(recorded)) => {
                state.compiler.materialize_within(&model, input, config, recorded, memory.clone()).await
            }
            _ => state.compiler.interpret_with_state(&model, input, instance, config, mode, identity).await,
        };
        count_errors(budget.as_ref(), read, &interpreted);
        match again(budget.as_ref(), read, acted(&interpreted), interpreted).await {
            Attempt::Done(interpreted) => break interpreted,
            Attempt::Again => continue,
            Attempt::Busy => return busy("interpreting"),
        }
    };
    // Always reports the revision that answered: the API keys its stage cache by it (B3).
    envelope_response(&state, interpreted, true, budget.as_ref(), read).await
}

/// The most an apply's parts may hold, as JSON text (form-state §3.3-§3.4): a folded state, and
/// a snapshot's changes and derived values. The API checks the same bounds before it calls; these
/// keep a request that skipped them from reaching the dialect.
const STATE_TEXT_LIMIT: usize = 512 * 1024;
const SNAPSHOT_TEXT_LIMIT: usize = 256 * 1024;
const CHANGES_LIMIT: usize = 5_000;

/// `/interpret`'s `apply` (form-state §3.4): `{ operation: "apply", model, state, changes,
/// derived, config? }` folds `changes` into `state` and answers the new state as `data`. `model`
/// and a non-empty `changes` array are required; `state` and `derived` must be present and may
/// be `null`. It takes no `input`, and runs as no one: `recorded` and `commandSession` are
/// refused, and only the request's memory is kept.
async fn apply(state: &AppState, body: &Value, budget: Option<&Arc<Budget>>, read: usize, memory: &Memory) -> Response {
    if body.get("input").is_some() {
        return bad_request("an apply takes no input");
    }
    if body.get("recorded").is_some() || body.get("commandSession").is_some() {
        return bad_request("an apply runs no command");
    }
    if is_absent(&body["model"]) {
        return bad_request("Missing required parameters: model and changes");
    }
    let Some(changes) = body.get("changes").and_then(Value::as_array).filter(|changes| !changes.is_empty()) else {
        return bad_request("changes must be a non-empty array");
    };
    let (Some(instance), Some(derived)) = (body.get("state"), body.get("derived")) else {
        return bad_request("an apply needs state and derived (either may be null)");
    };
    if !(instance.is_null() || instance.is_object()) || !(derived.is_null() || derived.is_object()) {
        return bad_request("state and derived must be objects or null");
    }
    let text = |part: &Value| serde_json::to_vec(part).map_or(usize::MAX, |bytes| bytes.len());
    if changes.len() > CHANGES_LIMIT
        || text(instance) > STATE_TEXT_LIMIT
        || text(&body["changes"]).saturating_add(text(derived)) > SNAPSHOT_TEXT_LIMIT
    {
        return too_large();
    }
    let model = match Model::from_json(&body["model"]) {
        Ok(model) => model,
        Err(message) => return bad_request(&message),
    };
    let present = |part: &'_ Value| if part.is_null() { None } else { Some(part.clone()) };
    let (instance, derived) = (present(instance), present(derived));
    let applied = loop {
        let folded = state
            .compiler
            .apply(&model, instance.as_ref(), changes, derived.as_ref(), &body["config"], memory.clone())
            .await;
        let applied = Compilation::applied(folded);
        count_errors(budget, read, &applied);
        match again(budget, read, false, applied).await {
            Attempt::Done(applied) => break applied,
            Attempt::Again => continue,
            Attempt::Busy => return busy("applying"),
        }
    };
    envelope_response(state, applied, true, budget, read).await
}

/// Whether a compile has acted: performed a protected write, or a command's occurrences. One
/// that has is never run again, and its answer always reports what it did.
fn acted(compiled: &Compilation) -> bool {
    !compiled.effects.is_empty() || compiled.occurrences.as_ref().is_some_and(|o| !o.is_empty())
}

/// What follows an attempt to compile.
enum Attempt<T> {
    /// Its answer.
    Done(T),
    /// It was refused for memory and hadn't acted: it has waited for what it wanted, and runs
    /// again.
    Again,
    /// It was refused and couldn't wait: 503.
    Busy,
}

/// After an attempt that held `read` bytes before it ran and made `result`: run it again once
/// the memory it wanted is there, if it was refused for it and hadn't `acted`. What it made is
/// dropped before it waits, so a waiting request holds nothing the pool hasn't counted.
async fn again<T>(budget: Option<&Arc<Budget>>, read: usize, acted: bool, result: T) -> Attempt<T> {
    let Some(budget) = budget.filter(|budget| budget.refused()) else { return Attempt::Done(result) };
    if acted {
        return Attempt::Done(result);
    }
    drop(result);
    if budget.turned_away() {
        return Attempt::Busy;
    }
    // The attempt is over: all it holds is what it read.
    budget.settle(read);
    let wanted = budget.retry(read);
    match budget.acquire(wanted).await {
        Ok(()) => Attempt::Again,
        Err(_) => Attempt::Busy,
    }
}

/// A compile's or an interpretation's answer, in the envelope the TypeScript servers use.
/// `read` is what the request leased before it was compiled: what it and what is made of it
/// hold.
///
/// A compile that has acted always answers what it did (its effects and occurrences): if its
/// data can't be sent, because it is too large or the memory for it doesn't come in time, its
/// envelope says so in place of the data. The kernel reserved the memory for that envelope
/// before each act ([`act_room`]), and it is kept until the answer is made.
async fn envelope_response(
    state: &AppState,
    mut compiled: Compilation,
    planned: bool,
    budget: Option<&Arc<Budget>>,
    read: usize,
) -> Response {
    let acted = acted(&compiled);
    let reserved = if acted { act_room(&compiled) } else { 0 };
    // The evaluation is over: what it held is freed, but for the value it made, its errors
    // (made before they could be leased, so counted now), and the room reserved for reporting
    // its acts.
    let value = compiled.result.as_ref().ok().and_then(graffiticode_l0000::Value::weight).unwrap_or(0);
    let keep = [read, value, errors_weight(&compiled.result), reserved].into_iter().fold(0, usize::saturating_add);
    let held = hold(budget, keep);
    // Under an admitted plan the gateway checks the revision that answered against the one
    // the plan pins.
    let revised = |mut envelope: Value| {
        if planned {
            envelope["revision"] = json!(state.revision);
        }
        envelope
    };
    let data = compiled.result.as_ref().ok().and_then(graffiticode_l0000::Value::json_size).unwrap_or(0);
    let size = data.saturating_add(envelope_parts(&compiled));
    // The data, errors, cache class and effects (the kernel's `Compiler::envelope`).
    let made = match held {
        Ok(()) => answer(budget, size, || revised(state.compiler.envelope(&compiled))).await,
        Err(short) => Err(short),
    };
    let short = match made {
        Ok(text) => return json_answer(text),
        Err(short) => short,
    };
    if short == Short::Busy && !acted {
        return busy("answering");
    }
    // What it did is reported with the accounts of its acts (one per act, bound to `ACT_NOTE`),
    // from the room reserved for the acts, as the answer is. They are kept where they are, the
    // rest dropped, and nothing is copied.
    let replaced = match short {
        Short::TooLarge => too_large_output(),
        Short::Busy => busy_output(),
    };
    let mut errors = match std::mem::replace(&mut compiled.result, Err(Vec::new())) {
        Err(errors) if acted => errors,
        _ => Vec::new(),
    };
    keep_act_accounts(&mut errors, &compiled);
    errors.insert(0, replaced);
    compiled.result = Err(errors);
    if let Some(budget) = budget {
        // All that is left is the request and, for a compile that acted, the room reserved for
        // this answer, which it is made from.
        budget.settle(read.saturating_add(reserved));
        budget.set_aside(reserved);
    }
    let size = envelope_parts(&compiled);
    let make = || revised(state.compiler.envelope(&compiled));
    match answer(budget, size, make).await {
        Ok(text) => json_answer(text),
        Err(_) if acted => {
            // Only an act whose record is larger than the kernel reserved for it gets here.
            tracing::warn!("a compile that acted is answered beyond its reserved memory");
            if let Some(budget) = budget {
                budget.overdraw();
            }
            json_answer(graffiticode_l0000::json_text(&make()))
        }
        Err(_) => busy("answering"),
    }
}

/// What a compile's errors take, if it failed: they were made before they could be leased.
fn errors_weight<T>(result: &Result<T, Vec<Diagnostic>>) -> usize {
    result.as_ref().err().map_or(0, |errors| weigh_each(errors))
}

/// The request holds `keep` bytes: what it leased beyond them goes back, and what it holds and
/// hadn't leased (a compile's errors) is leased now if the pool has it. It never waits: what it
/// hasn't leased would be held, uncounted, while it waited.
fn hold(budget: Option<&Arc<Budget>>, keep: usize) -> Result<(), Short> {
    let Some(budget) = budget else { return Ok(()) };
    budget.settle(keep);
    match keep.checked_sub(budget.leased()) {
        Some(more) if more > 0 => match budget.grow(more) {
            Grant::Granted => Ok(()),
            Grant::Never => Err(Short::TooLarge),
            Grant::Busy => Err(Short::Busy),
        },
        _ => Ok(()),
    }
}

/// After an attempt that held `read` bytes before it ran: what it `made` that the pool hasn't
/// counted (its errors, or a model's payload) is counted now, and what its evaluation leased
/// beyond it goes back. If the pool hasn't the memory now, the attempt is refused, to be run
/// again once it has ([`again`]): it doesn't wait holding what it made. More than the pool is
/// left to its answer, which is too large to send.
fn count(budget: Option<&Arc<Budget>>, read: usize, made: usize) {
    if made == 0 {
        return;
    }
    if hold(budget, read.saturating_add(made)) == Err(Short::Busy)
        && let Some(budget) = budget
    {
        budget.refuse();
    }
}

/// [`count`]s a compile's errors, if it failed and hadn't acted. One that acted is never run
/// again: its errors are counted with its answer, made from the room reserved for it if the
/// pool hasn't them ([`envelope_response`]).
fn count_errors(budget: Option<&Arc<Budget>>, read: usize, compiled: &Compilation) {
    if !acted(compiled) {
        count(budget, read, errors_weight(&compiled.result));
    }
}

/// What the kernel reserved, before a compile's acts, for the answer that reports them: no more
/// than it reserved, for the records the compile made ([`graffiticode_l0000::memory::ACT_ROOM`]
/// each, and [`graffiticode_l0000::memory::ACT_ANSWER_ROOM`] once).
fn act_room(compiled: &Compilation) -> usize {
    use graffiticode_l0000::memory::{ACT_ANSWER_ROOM, ACT_ROOM};
    ACT_ROOM.saturating_mul(act_records(compiled)).saturating_add(ACT_ANSWER_ROOM)
}

/// Keeps of a compile's `errors` only the accounts of its acts, bound to `ACT_NOTE`, one per
/// act: for each write, the latest error naming its function not already kept for another;
/// then, for each of a command's occurrences, the latest left that names any function. What
/// the list held beyond them is given back.
fn keep_act_accounts(errors: &mut Vec<Diagnostic>, compiled: &Compilation) {
    let mut kept = vec![false; errors.len()];
    let mut take = |matches: &dyn Fn(&Diagnostic) -> bool| {
        if let Some(index) = (0..errors.len()).rev().find(|&index| !kept[index] && matches(&errors[index])) {
            kept[index] = true;
        }
    };
    for effect in &compiled.effects {
        take(&|error| error.function.as_deref() == Some(effect.function.as_str()));
    }
    let occurrences: usize = compiled.occurrences.as_ref().map_or(0, |o| o.values().map(Vec::len).sum());
    for _ in 0..occurrences {
        take(&|error| error.function.is_some());
    }
    let mut index = 0;
    errors.retain(|_| {
        index += 1;
        kept[index - 1]
    });
    // The room the dropped ones took goes back, with one slot for the error put before them.
    errors.shrink_to_fit();
    errors.reserve_exact(1);
    for error in errors.iter_mut() {
        error.bound(graffiticode_l0000::memory::ACT_NOTE);
    }
}

/// The records of a compile's acts: its writes' effects and its command's occurrences.
fn act_records(compiled: &Compilation) -> usize {
    let occurrences: usize = compiled.occurrences.as_ref().map_or(0, |o| o.values().map(Vec::len).sum());
    compiled.effects.len() + occurrences
}

/// What an envelope's parts besides its data take as JSON, counted one at a time (each made,
/// weighed and dropped): its errors, effects, occurrences and replayed occurrences. A compile
/// may report [`graffiticode_l0000::MAX_DIAGNOSTICS`] errors of up to 10,000 bytes each.
fn envelope_parts(compiled: &Compilation) -> usize {
    let errors = match &compiled.result {
        Ok(_) => 0,
        Err(errors) => weigh_each(errors),
    };
    let by_intent = |occurrences: &Option<std::collections::BTreeMap<String, Vec<String>>>| {
        occurrences.as_ref().map_or(0, |occurrences| {
            occurrences
                .iter()
                .map(|(intent, ids)| JSON_FIELD.saturating_add(intent.len()).saturating_add(weigh_each(ids)))
                .fold(JSON_OBJECT, usize::saturating_add)
        })
    };
    [errors, weigh_each(&compiled.effects), by_intent(&compiled.occurrences), by_intent(&compiled.replayed)]
        .into_iter()
        .fold(0, usize::saturating_add)
}

/// What a JSON value takes where it is kept.
const JSON_CELL: usize = size_of::<Value>();
/// At least what one field of a JSON object takes beside its name and value.
const JSON_FIELD: usize = 128;
/// At least what a JSON object with fields takes beside them.
const JSON_OBJECT: usize = 128;

/// What a list of `items` takes as JSON, as [`graffiticode_l0000::json_weight`] counts it.
fn weigh_each<T: serde::Serialize>(items: &[T]) -> usize {
    items
        .iter()
        .map(|item| serde_json::to_value(item).map_or(JSON_CELL, |json| graffiticode_l0000::json_weight(&json)))
        .fold(JSON_CELL, usize::saturating_add)
}

fn json_answer(text: String) -> Response {
    ([(CONTENT_TYPE, "application/json")], text).into_response()
}

/// An answer's text, leased before it is made: `make` makes its JSON, taking `size` bytes
/// besides [`ENVELOPE_ROOM`], and its text is written into a buffer of its length. Each lease
/// waits, in order, for memory the pool hasn't now. `TooLarge` when it would take more than
/// [`RESPONSE_ROOM`] or the pool; `Busy` when the memory didn't come in time. Numbers are
/// written as `JSON.stringify` writes them, as the TypeScript servers answer.
async fn answer(budget: Option<&Arc<Budget>>, size: usize, make: impl FnOnce() -> Value) -> Result<String, Short> {
    let mut taken = 0usize;
    let mut take = async |bytes: usize| {
        taken = taken.saturating_add(bytes);
        if taken > RESPONSE_ROOM {
            return Err(Short::TooLarge);
        }
        match budget {
            Some(budget) => budget.take(bytes).await,
            None => Ok(()),
        }
    };
    take(size.saturating_add(ENVELOPE_ROOM)).await?;
    let envelope = make();
    let len = graffiticode_l0000::json_text_len(&envelope);
    take(len).await?;
    Ok(graffiticode_l0000::json_text_sized(&envelope, len))
}

/// The error an answer too large to send is replaced with.
fn too_large_output() -> Diagnostic {
    Diagnostic::new("The program's output is too large to send.")
}

/// The error an answer is replaced with when the memory to send it didn't come in time.
fn busy_output() -> Diagnostic {
    Diagnostic {
        reason: Some("unavailable".to_owned()),
        ..Diagnostic::new("The language server was too busy to send the program's output.")
    }
}

/// Preflight is side-effect free: it reads no user token and runs nothing.
async fn preflight(State(state): State<AppState>, headers: HeaderMap, request: Request) -> Response {
    let refused = |status: StatusCode, reason: &str, message: String| {
        let error = refusal_error(status.as_u16(), message, reason);
        (status, Json(json!({ "status": "error", "error": error, "data": null })))
    };
    let (status, body) = 'answer: {
        if let Err(caller) = state.gateways.verify(&headers).await {
            break 'answer refused(caller.status, caller.reason, "preflight is for the gateway only".to_owned());
        }
        // Taken, and read, only once the caller is known to be the gateway.
        let Ok(body) = JsonBody::from_request(request, &state).await;
        let (memory, budget) = (body.memory(), body.budget());
        let body = match body
            .read_waiting(state.request_room, &[("code", CODE), ("config", CONFIG), ("lang", METADATA)])
            .await
        {
            Ok(body) => body,
            Err(BodyError::Busy) => return busy("reading its body"),
            Err(BodyError::TooLarge) => {
                let message = "the request is too large to read".to_owned();
                break 'answer refused(StatusCode::PAYLOAD_TOO_LARGE, TOO_LARGE_REASON, message);
            }
            Err(BodyError::NotJson) => Value::Null,
        };
        let stage = body["stage"].as_str().filter(|stage| is_stage(stage));
        let (Some(stage), code @ Value::Object(_)) = (stage, &body["code"]) else {
            let message = "preflight needs { stage, lang, code, config? }".to_owned();
            break 'answer refused(StatusCode::BAD_REQUEST, "bad-request", message);
        };
        let lang = match &body["lang"] {
            Value::String(lang) => Some(lang.clone()),
            Value::Number(lang) => Some(lang.to_string()),
            _ => None,
        };
        let ours = state.compiler.lang_id();
        if let Some(lang) = lang.filter(|lang| canonical_lang(lang) != ours) {
            let message = format!("this compiler is {ours}, not {lang}");
            break 'answer refused(StatusCode::BAD_REQUEST, "bad-request", message);
        }
        // `config` is what a compile runs with; a caller's `options` never reach the compiler,
        // so they are not hashed, and preflight and compile agree on the options digest.
        let read = budget.as_ref().map_or(0, |budget| budget.leased());
        // Its parts were made with the program, whose room counts them (CODE), but for its
        // errors, made before they could be leased and counted as soon as they are; its answer
        // is leased as any other.
        let manifest = loop {
            let manifest = state.compiler.preflight_within(code, stage, &body["config"], &memory);
            count(budget.as_ref(), read, errors_weight(&manifest));
            match again(budget.as_ref(), read, false, manifest).await {
                Attempt::Done(manifest) => break manifest,
                Attempt::Again => continue,
                Attempt::Busy => return busy("holding its preflight's errors"),
            }
        };
        let size = match &manifest {
            Ok(manifest) => weigh_each(std::slice::from_ref(manifest)),
            Err(errors) => weigh_each(errors),
        };
        let make = || {
            let data = match &manifest {
                Ok(manifest) => json!({ "manifest": manifest }),
                Err(errors) => json!({ "errors": errors }),
            };
            // Moved in, not copied, as `json!` would.
            let mut envelope = json!({ "status": "success" });
            envelope["data"] = data;
            envelope
        };
        match answer(budget.as_ref(), size, make).await {
            Ok(text) => {
                return ([(CACHE_CONTROL, "no-store"), (CONTENT_TYPE, "application/json")], text).into_response();
            }
            Err(Short::Busy) => return busy("answering its preflight"),
            Err(Short::TooLarge) => {
                let message = "the program's manifest is too large to send".to_owned();
                break 'answer refused(StatusCode::PAYLOAD_TOO_LARGE, TOO_LARGE_REASON, message);
            }
        }
    };
    (status, [(CACHE_CONTROL, "no-store")], body).into_response()
}

/// `s0` … `s999`: a stage's position in the chain.
fn is_stage(stage: &str) -> bool {
    stage.strip_prefix('s').is_some_and(|n| (1..=3).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}

/// `error` stays the message string callers read today (a versioned change may make it an
/// object, error handling step 4); its reason and category are siblings beside it.
fn bad_request(message: &str) -> Response {
    let (category, _) = public_error::classify(Some(BAD_REQUEST_REASON));
    let body = json!({ "error": message, "reason": BAD_REQUEST_REASON, "category": category });
    (StatusCode::BAD_REQUEST, Json(body)).into_response()
}

const BAD_REQUEST_REASON: &str = "bad-request";
const TOO_LARGE_REASON: &str = "input-too-large";

/// A body whose JSON, or what the kernel makes of it, would take more than the room for it.
fn too_large() -> Response {
    let (category, _) = public_error::classify(Some(TOO_LARGE_REASON));
    let body = json!({ "error": "the request is too large to read", "reason": TOO_LARGE_REASON, "category": category });
    (StatusCode::PAYLOAD_TOO_LARGE, Json(body)).into_response()
}

/// A request's JSON body, read when the handler asks: within `BODY_LIMIT` on the wire and
/// [`REQUEST_ROOM`] in memory, which covers both the value read and what the kernel makes of
/// its parts. It takes what `axum::Json` takes (by content type), and reads the same value
/// `serde_json` would.
///
/// Its bytes, and all that is read from them, are leased from the request's [`Budget`] (put
/// there by `metered`) before they are allocated; without one there is no pool.
pub struct JsonBody {
    bytes: Result<Bytes, BodyError>,
    budget: Option<Arc<Budget>>,
}

/// Why a request's body was not read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BodyError {
    /// It isn't JSON, isn't marked as JSON, or is longer than the wire limit; each is answered
    /// as a missing body, as before.
    NotJson,
    /// It would take more than the room for it.
    TooLarge,
    /// The instance's pool hasn't the memory for it now.
    Busy,
}

/// What the kernel may make of one part of a request, as so many times its [`json_weight`] and
/// its text's length ([`json_text_len`]). Each conversion the kernel makes takes no more than
/// the part's weight (a copy, a `Value`, an AST), and each text no more than three times its
/// length (the kernel's `read` tests); these add up what a route makes, where it all may be
/// held at once.
///
/// [`json_weight`]: graffiticode_l0000::json_weight
/// [`json_text_len`]: graffiticode_l0000::json_text_len
#[derive(Clone, Copy, Debug)]
pub struct Conversion {
    weights: usize,
    texts: usize,
}

/// A program: normalized (a copy), its AST and a copy kept, a model's copy, and its digests
/// and model text.
pub const CODE: Conversion = Conversion { weights: 5, texts: 9 };
/// Data, or an interpretation's input: one `Value`.
pub const DATA: Conversion = Conversion { weights: 1, texts: 0 };
/// A configuration: one `Value`, and its digest.
pub const CONFIG: Conversion = Conversion { weights: 2, texts: 3 };
/// A model: its copy, its digest's copy and text, and its program, if it is a plan.
pub const MODEL: Conversion = Conversion { weights: 2 + CODE.weights, texts: 3 + CODE.texts };
/// A stage's recorded occurrences: their copy and their index.
pub const RECORDED: Conversion = Conversion { weights: 2, texts: 0 };
/// An instance's state (form-state §3.3): its copy, and the one the dialect folds into.
pub const STATE: Conversion = Conversion { weights: 2, texts: 0 };
/// An apply's changes: their copy, and the dialect's reading of them.
pub const CHANGES: Conversion = Conversion { weights: 2, texts: 0 };
/// An apply's derived values: their copy, and the one kept in the new state.
pub const DERIVED: Conversion = Conversion { weights: 2, texts: 0 };
/// A field the server copies into the caller's identity, or a token it verifies: its copy, the
/// copies the compile keeps and hands on, and the text of a request that carries it.
pub const METADATA: Conversion = Conversion { weights: 4, texts: 2 };
/// The fields a compile or an interpretation copies out of the body for who is asking
/// (`request_identity`, and `/interpret`'s `start`).
const IDENTITY: &[(&str, Conversion)] = &[
    ("auth", METADATA),
    ("connectionId", METADATA),
    ("invocationToken", METADATA),
    ("stage", METADATA),
    ("admissionToken", METADATA),
    ("commandSession", METADATA),
];

impl JsonBody {
    /// The request's memory, which the kernel leases from.
    pub fn memory(&self) -> Memory {
        self.budget.as_ref().map(Budget::memory).unwrap_or_default()
    }

    pub fn budget(&self) -> Option<Arc<Budget>> {
        self.budget.clone()
    }

    /// The body, if it and what the kernel makes of its `parts` fit in `room`.
    pub fn read_within(&self, room: usize, parts: &[(&str, Conversion)]) -> Result<Value, BodyError> {
        let bytes = self.bytes.as_ref().map_err(|err| *err)?;
        let room = Allowance::new(&self.memory(), room);
        let body = graffiticode_l0000::read_request(bytes, &room).map_err(|err| match err {
            graffiticode_l0000::RequestError::TooLarge => BodyError::TooLarge,
            graffiticode_l0000::RequestError::Busy => BodyError::Busy,
            graffiticode_l0000::RequestError::Syntax(_) => BodyError::NotJson,
        })?;
        let needs = parts
            .iter()
            .filter_map(|(name, conversion)| body.get(name).map(|part| (part, conversion)))
            .map(|(part, conversion)| {
                let weight = graffiticode_l0000::json_weight(part).saturating_mul(conversion.weights);
                let text = graffiticode_l0000::json_text_len(part).saturating_mul(conversion.texts);
                weight.saturating_add(text)
            })
            .fold(0, usize::saturating_add);
        room.take(needs, 0).map_err(|short| match short {
            Short::TooLarge => BodyError::TooLarge,
            Short::Busy => BodyError::Busy,
        })?;
        Ok(body)
    }

    /// [`Self::read_within`], read again once the pool has the memory it wanted, if it hadn't
    /// it at first: in order, until the request's deadline ([`pool::WAIT`]).
    pub async fn read_waiting(&self, room: usize, parts: &[(&str, Conversion)]) -> Result<Value, BodyError> {
        loop {
            let held = self.budget.as_ref().map_or(0, |budget| budget.leased());
            let read = self.read_within(room, parts);
            let Some(budget) = self.budget.as_ref().filter(|_| read == Err(BodyError::Busy)) else { return read };
            if budget.turned_away() {
                return read;
            }
            // What the read leased is freed with it.
            budget.settle(held);
            let wanted = budget.retry(held);
            budget.acquire(wanted).await.map_err(|short| match short {
                Short::TooLarge => BodyError::TooLarge,
                Short::Busy => BodyError::Busy,
            })?;
        }
    }
}

/// A body of at most [`BODY_LIMIT`] bytes, each leased from the request's `budget` before its
/// buffer is allocated, waiting for the pool if need be: all of it at once when its length is
/// declared, otherwise as the buffer grows (the old buffer is still there while it moves to the
/// new one). What the connection holds of it while it arrives is no more than its read buffer.
async fn read_body(request: Request, budget: Option<&Arc<Budget>>) -> Result<Bytes, BodyError> {
    use http_body_util::BodyExt;
    let lease = async |bytes: usize| match budget {
        None => Ok(()),
        Some(budget) => budget.take(bytes).await.map_err(|short| match short {
            Short::TooLarge => BodyError::TooLarge,
            Short::Busy => BodyError::Busy,
        }),
    };
    let declared = request.headers().get(CONTENT_LENGTH).and_then(|len| len.to_str().ok()?.parse::<usize>().ok());
    if declared.is_some_and(|len| len > BODY_LIMIT) {
        return Err(BodyError::NotJson);
    }
    let mut body = request.into_body();
    let mut buffer = Vec::new();
    let mut refused = match declared {
        Some(len) => lease(len).await.err(),
        None => None,
    };
    if refused.is_none() {
        buffer.reserve_exact(declared.unwrap_or(0));
    }
    while let Some(frame) = body.frame().await {
        let Ok(data) = frame.map_err(|_| BodyError::NotJson)?.into_data() else { continue };
        let len = buffer.len() + data.len();
        if len > BODY_LIMIT {
            return Err(BodyError::NotJson);
        }
        // Refused, the rest is read and dropped, so the caller is answered and not reset.
        if refused.is_some() {
            buffer.clear();
            continue;
        }
        if len > buffer.capacity() {
            let capacity = len.max(2 * buffer.capacity()).min(BODY_LIMIT);
            if let Err(err) = lease(capacity).await {
                refused = Some(err);
                buffer = Vec::new();
                continue;
            }
            buffer.reserve_exact(capacity - buffer.len());
        }
        buffer.extend_from_slice(&data);
    }
    match refused {
        Some(err) => Err(err),
        None => Ok(Bytes::from(buffer)),
    }
}

impl<S: Send + Sync> FromRequest<S> for JsonBody {
    type Rejection = std::convert::Infallible;

    async fn from_request(request: Request, _state: &S) -> Result<Self, Self::Rejection> {
        let budget = request.extensions().get::<Arc<Budget>>().cloned();
        if !is_json(request.headers()) {
            return Ok(JsonBody { bytes: Err(BodyError::NotJson), budget });
        }
        Ok(JsonBody { bytes: read_body(request, budget.as_ref()).await, budget })
    }
}

/// What `axum::Json` accepts (axum 0.8, `json_content_type`): a content type that parses as a
/// MIME type, `application/json` or any `application/…+json`.
fn is_json(headers: &HeaderMap) -> bool {
    let Some(content_type) = headers.get(CONTENT_TYPE).and_then(|value| value.to_str().ok()) else {
        return false;
    };
    let Ok(mime) = content_type.parse::<mime::Mime>() else {
        return false;
    };
    mime.type_() == "application" && (mime.subtype() == "json" || mime.suffix().is_some_and(|name| name == "json"))
}

/// An error object's fields: its existing `code` and `message`, and its `reason` with that
/// reason's category (error handling proposal, PR 2c; common's table, so an unregistered
/// reason is `unavailable`).
fn refusal_error(code: u16, message: String, reason: &str) -> Value {
    let (category, _) = public_error::classify(Some(reason));
    json!({ "code": code, "message": message, "reason": reason, "category": category })
}

/// `code` and `data` are required; an empty object counts as present.
fn is_absent(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => true,
        Value::Number(n) => n.as_f64() == Some(0.0),
        Value::String(s) => s.is_empty(),
        _ => false,
    }
}

fn query_param(query: &str, name: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Pair(String, String);
    let pairs: Vec<Pair> = serde_urlencoded::from_str(query).ok()?;
    pairs.into_iter().find(|Pair(key, _)| key == name).map(|Pair(_, value)| value)
}

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name).ok().filter(|value| !value.is_empty()).unwrap_or_else(|| default.to_owned())
}

/// Runs the language server for `dialect` until the process is told to stop.
///
/// Everything else comes from the environment: `PORT` (default `50000`), `AUTH_URL`,
/// `STATIC_DIR` (default `static`), `LOG_LEVEL`, `GRAFFITICODE_API_URL`, the
/// `GRAFFITICODE_SECRET_KEY(S)` keyring, and for chain admission `POLICY_URL`,
/// `PREFLIGHT_GATEWAYS`, `K_REVISION` and `GC_IMAGE_DIGEST`.
pub async fn serve(dialect: impl Dialect + 'static, lexicon: &Lexicon) -> Result<(), Box<dyn std::error::Error>> {
    serve_with(dialect, lexicon, HttpCaching::default()).await
}

/// [`serve`], with a language's own HTTP caching.
pub async fn serve_with(
    dialect: impl Dialect + 'static,
    lexicon: &Lexicon,
    caching: HttpCaching,
) -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().with_env_filter(env_or("LOG_LEVEL", "info")).init();

    let port: u16 = env_or("PORT", "50000").parse()?;
    let auth_url = env_or("AUTH_URL", "https://auth.graffiticode.org");
    let static_dir = env_or("STATIC_DIR", "static");
    if !std::path::Path::new(&static_dir).join("index.html").is_file() {
        tracing::warn!(%static_dir, "no index.html in the static directory; /form will be 404 (run `npm run build:static`)");
    }

    // ISOLATE-01: every outbound request goes through the egress proxy when HTTPS_PROXY is set;
    // identity tokens come from the metadata server directly (`MetadataIdTokens::direct`).
    let egress = graffiticode_l0000::egress::EgressEnv::from_env();
    if let Some((proxy, _)) = &egress.proxy {
        tracing::info!(%proxy, "outbound requests go through the egress proxy");
    }
    let client = graffiticode_l0000::egress::client_builder_with(&egress)?
        .timeout(std::time::Duration::from_secs(15))
        .build()?;
    let revision = RevisionIdentity::from_env();
    let mut compiler = Compiler::new(dialect)
        .with_schemas(HttpSchemas::from_env(client.clone()))
        .with_keyring(Keyring::from_env())
        .with_revision(revision.clone());
    // Chain admission: with POLICY_URL, a stage of an admitted plan asks policy for its
    // binding. BROKER_URL is needed only by a language with protected functions.
    let policy_url = env_or("POLICY_URL", "");
    if !policy_url.is_empty() {
        let broker_url = Some(env_or("BROKER_URL", "")).filter(|url| !url.is_empty());
        let id_tokens = MetadataIdTokens::direct()?;
        compiler = compiler.with_policy(HttpPolicyClient::new(client.clone(), policy_url, broker_url, id_tokens));
    }
    // The gateway service accounts allowed to preflight. With none, every preflight is refused.
    let gateways: Vec<String> = env_or("PREFLIGHT_GATEWAYS", "").split(',').map(str::to_owned).collect();
    let lang_id = compiler.lang_id().to_owned();
    let system_preview_direct = env_or("SYSTEM_PREVIEW_DIRECT", "") == "1";
    let (pool, source) = Pool::for_instance(compiler.untracked_memory());
    tracing::info!(pool = pool.size(), %source, "requests share a memory pool");
    if system_preview_direct && compiler.system_sessions_gateway_only() {
        tracing::warn!("SYSTEM_PREVIEW_DIRECT=1: any direct caller's no-connection preview may be signed");
    }
    let state = AppState {
        gateways: Arc::new(GoogleGateways::new(client.clone(), &lang_id, &gateways)),
        system_preview_direct,
        verifier: Arc::new(auth::CachingVerifier::new(
            AuthService::new(client, &auth_url),
            auth::CachingVerifier::<AuthService>::DEFAULT_TTL,
            auth::CachingVerifier::<AuthService>::DEFAULT_MAX,
        )),
        revision: revision.revision,
        request_room: REQUEST_ROOM,
        pool,
        lexicon: serde_json::to_string(lexicon)?.into(),
        compiler,
    };

    let address = std::net::SocketAddr::from((std::net::Ipv4Addr::UNSPECIFIED, port));
    let listener = tokio::net::TcpListener::bind(address).await?;
    tracing::info!(lang = %lang_id, port, %auth_url, %static_dir, "language server listening");
    axum::serve(listener, app_with(state, static_dir, caching)).with_graceful_shutdown(shutdown()).await?;
    Ok(())
}

/// Cloud Run stops an instance with SIGTERM; finish the requests in flight first.
async fn shutdown() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut terminate = signal(SignalKind::terminate()).expect("install the SIGTERM handler");
    tokio::select! {
        _ = terminate.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{AuthContext, AuthError};
    use crate::gateway::CallerRefused;
    use graffiticode_l0000::memory::{Grant, Lease};
    use graffiticode_l0000::{EffectStatus, L0000, Mode, ProtectedEffect};
    use http_body_util::BodyExt;
    use std::time::Duration;

    struct Nobody;

    #[async_trait::async_trait]
    impl TokenVerifier for Nobody {
        async fn verify(&self, _token: &str) -> Result<AuthContext, AuthError> {
            Err(AuthError::rejected("401", "no tokens here"))
        }
    }

    #[async_trait::async_trait]
    impl GatewayVerifier for Nobody {
        async fn verify(&self, _headers: &HeaderMap) -> Result<(), CallerRefused> {
            Err(CallerRefused { status: StatusCode::FORBIDDEN, reason: "route-not-allowed-for-caller" })
        }
    }

    fn state(pool: &Arc<Pool>) -> AppState {
        AppState {
            compiler: Compiler::new(L0000),
            verifier: Arc::new(Nobody),
            gateways: Arc::new(Nobody),
            system_preview_direct: false,
            revision: None,
            request_room: REQUEST_ROOM,
            pool: pool.clone(),
            lexicon: "{}".into(),
        }
    }

    /// A compile that wrote, with `result` to answer.
    fn wrote(result: graffiticode_l0000::Value) -> Compilation {
        Compilation {
            result: Ok(result),
            effects: vec![ProtectedEffect {
                function: "save-it".into(),
                op: "toy.write".into(),
                status: EffectStatus::Succeeded,
                steps: vec!["items".into()],
                failed_step: None,
                reason: None,
                category: None,
                replayed: false,
            }],
            occurrences: None,
            restriction: None,
            mode: Mode::Present,
            replayed: None,
            resume: None,
        }
    }

    /// A compile that wrote holds what it read and the room the kernel reserved before the write,
    /// and nothing else is free: whether its data is too large or the pool has nothing to give,
    /// its answer reports the write, made from that room, and nothing beyond the pool.
    #[tokio::test]
    async fn an_acted_compiles_answer_is_made_from_the_room_reserved_for_it() {
        for (data, error) in [
            (2 << 20, "The program's output is too large to send."),
            (100 << 10, "The language server was too busy to send the program's output."),
        ] {
            let pool = Pool::waiting(1 << 20, Duration::from_millis(50));
            let compiled = wrote(graffiticode_l0000::Value::from("x".repeat(data)));
            let (read, reserved) = (4096, act_room(&compiled));
            let budget = Budget::new(&pool);
            assert_eq!(budget.grow(read + reserved), Grant::Granted);
            let others = Budget::new(&pool);
            assert_eq!(others.grow(pool.free()), Grant::Granted);
            let response = envelope_response(&state(&pool), compiled, false, Some(&budget), read).await;
            assert_eq!(response.status(), StatusCode::OK);
            let body = response.into_body().collect().await.unwrap().to_bytes();
            let answer: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(answer["effects"][0]["status"], "succeeded", "{answer}");
            assert_eq!(answer["errors"][0]["message"], error);
            assert_eq!(pool.overdrafts(), 0, "made beyond its reserved room");
            assert!(budget.leased() <= read + reserved);
        }
    }

    /// A compile that wrote and kept its write's account without room for it (the kernel keeps
    /// one per act, bound to `ACT_NOTE`): with nothing free, its answer still reports the
    /// write and that account, made from the room reserved for it. (From the review of
    /// 7e4f3b43, where it was replaced by the busy error.)
    #[tokio::test]
    async fn a_writes_account_is_answered_from_the_room_reserved_for_it() {
        let pool = Pool::waiting(1 << 20, Duration::from_millis(50));
        let mut compiled = wrote(graffiticode_l0000::Value::Null);
        let mut account = Diagnostic {
            code: Some("authorization-denied:not-granted".into()),
            stage: Some("s".repeat(9_500)),
            function: Some("save-it".into()),
            ..Diagnostic::new(format!("Error: Item bank save partial {}", "x".repeat(9_000)))
        };
        account.bound(graffiticode_l0000::memory::ACT_NOTE);
        compiled.result = Err(vec![account]);
        let (read, reserved) = (4096, act_room(&compiled));
        let budget = Budget::new(&pool);
        assert_eq!(budget.grow(read + reserved), Grant::Granted);
        let others = Budget::new(&pool);
        assert_eq!(others.grow(pool.free()), Grant::Granted);
        let response = envelope_response(&state(&pool), compiled, false, Some(&budget), read).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let answer: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(answer["effects"][0]["status"], "succeeded", "{answer}");
        let errors = answer["errors"].as_array().unwrap();
        assert_eq!(errors.len(), 2, "{answer}");
        assert!(errors[1]["message"].as_str().unwrap().starts_with("Error: Item bank save partial"));
        assert_eq!(errors[1]["code"], "authorization-denied:not-granted");
        assert_eq!(pool.overdrafts(), 0, "made beyond its reserved room");
        assert!(budget.leased() <= read + reserved);
    }

    /// Counts what this thread allocates (a test's own runtime runs on its thread), to see that
    /// keeping an act's account copies nothing.
    struct Counting;

    thread_local! {
        static NOW: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        static PEAK: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    fn grew(bytes: usize) {
        let _ = NOW.try_with(|now| {
            now.set(now.get() + bytes);
            let _ = PEAK.try_with(|peak| peak.set(peak.get().max(now.get())));
        });
    }

    fn shrank(bytes: usize) {
        let _ = NOW.try_with(|now| now.set(now.get().saturating_sub(bytes)));
    }

    unsafe impl std::alloc::GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: std::alloc::Layout) -> *mut u8 {
            grew(layout.size());
            unsafe { std::alloc::System.alloc(layout) }
        }
        unsafe fn dealloc(&self, at: *mut u8, layout: std::alloc::Layout) {
            shrank(layout.size());
            unsafe { std::alloc::System.dealloc(at, layout) }
        }
        unsafe fn realloc(&self, at: *mut u8, layout: std::alloc::Layout, size: usize) -> *mut u8 {
            // Both may exist while one is copied to the other.
            grew(size);
            shrank(layout.size());
            unsafe { std::alloc::System.realloc(at, layout, size) }
        }
    }

    #[global_allocator]
    static ALLOCATOR: Counting = Counting;

    /// Each write gets its own account: a function's later errors don't take another write's
    /// place. (From the review of b6ae3b3a.)
    #[test]
    fn a_functions_later_errors_dont_take_another_writes_place() {
        let mut compiled = wrote(graffiticode_l0000::Value::Null);
        let mut second = compiled.effects[0].clone();
        second.function = "publish-it".into();
        compiled.effects.push(second);
        let note = |function: &str, code: &str| Diagnostic {
            function: Some(function.into()),
            ..Diagnostic::new("The write did not finish.").with_code(code)
        };
        let mut errors = vec![
            note("publish-it", "publish-partial"),
            note("save-it", "save-earlier"),
            note("save-it", "save-latest"),
        ];
        keep_act_accounts(&mut errors, &compiled);
        let codes: Vec<_> = errors.iter().filter_map(|error| error.code.as_deref()).collect();
        assert_eq!(codes, ["publish-partial", "save-latest"]);
    }

    /// What the list held for the errors that weren't kept is given back before the answer's
    /// lease is settled. (From the review of b6ae3b3a: 2,000 errors kept 500 KiB.)
    #[test]
    fn the_room_of_errors_not_kept_is_given_back() {
        let compiled = wrote(graffiticode_l0000::Value::Null);
        let mut errors = vec![Diagnostic::new("Source error."); 2_000];
        errors[1_999].function = Some("save-it".into());
        keep_act_accounts(&mut errors, &compiled);
        let slots = errors.capacity() * size_of::<Diagnostic>();
        assert!(slots <= act_room(&compiled), "{slots} bytes kept against {}", act_room(&compiled));
    }

    /// Keeping an act's account copies nothing: it is bound where it is (each cut text is
    /// reallocated smaller, at most `ACT_NOTE` in all), and what else there was is dropped.
    /// (From the review of c98fe721: it was cloned whole, then bound.)
    #[test]
    fn an_acts_account_is_kept_without_a_copy() {
        let compiled = wrote(graffiticode_l0000::Value::Null);
        let mut errors = vec![
            Diagnostic::new("u".repeat(9_000)).with_code("source-check"),
            Diagnostic {
                function: Some("save-it".into()),
                stage: Some("s".repeat(9_500)),
                ..Diagnostic::new("m".repeat(9_500)).with_code("write-partial")
            },
        ];
        let base = NOW.with(std::cell::Cell::get);
        PEAK.with(|peak| peak.set(base));
        keep_act_accounts(&mut errors, &compiled);
        let peak = PEAK.with(std::cell::Cell::get) - base;
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code.as_deref(), Some("write-partial"));
        assert!(peak <= graffiticode_l0000::memory::ACT_NOTE + 1024, "{peak} bytes allocated beside it");
    }

    /// An unrelated error doesn't take the place of the write's account: the account is the
    /// one that names the write's function. (From the review of c98fe721.)
    #[tokio::test]
    async fn a_writes_account_outlasts_an_earlier_unrelated_error() {
        let pool = Pool::waiting(1 << 20, Duration::from_millis(50));
        let mut compiled = wrote(graffiticode_l0000::Value::Null);
        let unrelated = Diagnostic::new("An unrelated check failed.").with_code("source-check");
        let account = Diagnostic {
            function: Some("save-it".into()),
            ..Diagnostic::new("The write could not finish.").with_code("write-partial")
        };
        compiled.result = Err(vec![unrelated, account]);
        let read = 4096;
        let budget = Budget::new(&pool);
        assert_eq!(budget.grow(read + act_room(&compiled)), Grant::Granted);
        let others = Budget::new(&pool);
        assert_eq!(others.grow(pool.free()), Grant::Granted);
        let response = envelope_response(&state(&pool), compiled, false, Some(&budget), read).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let answer: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(answer["effects"][0]["fn"], "save-it");
        assert_eq!(pool.overdrafts(), 0);
        assert_eq!(answer["errors"].as_array().unwrap().len(), 2, "{answer}");
        assert_eq!(answer["errors"][1]["code"], "write-partial", "{answer}");
    }

    /// A writer turned away by an older waiting request still answers its write from the room
    /// it reserved: the reserve is its own. (From the review of dc618b0f.)
    #[tokio::test]
    async fn a_writer_turned_away_still_answers_from_its_reserved_room() {
        let pool = Pool::waiting(1024 * 1024, Duration::from_secs(2));
        let older = Budget::new(&pool);
        let writer = Budget::new(&pool);
        let c = wrote(graffiticode_l0000::Value::from("x".repeat(16 * 1024)));
        let read = 4096;
        let reserved = act_room(&c);
        assert_eq!(writer.grow(read + reserved + c.result.as_ref().unwrap().weight().unwrap()), Grant::Granted);
        assert_eq!(older.grow(pool.free()), Grant::Granted);
        let older_waits = tokio::spawn(async move { older.acquire(32768).await });
        while pool.waiting_requests() == 0 {
            tokio::task::yield_now().await;
        }
        let response = envelope_response(&state(&pool), c, false, Some(&writer), read).await;
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let answer: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(answer["effects"][0]["status"], "succeeded");
        assert!(writer.turned_away());
        drop(writer);
        assert_eq!(older_waits.await.unwrap(), Ok(()));
        assert_eq!(pool.overdrafts(), 0);
    }
}
