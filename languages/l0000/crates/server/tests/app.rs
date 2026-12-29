// SPDX-License-Identifier: MIT

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use aws_lc_rs::encoding::AsDer;
use aws_lc_rs::rsa::{KeyPair as RsaKeyPair, KeySize};
use aws_lc_rs::signature::KeyPair as _;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use graffiticode_l0000::canonical::args_digest;
use graffiticode_l0000::{Compiler, L0000, RevisionIdentity};
use http_body_util::BodyExt;
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use l0000r_server::auth::{AuthContext, AuthError, TokenVerifier};
use l0000r_server::gateway::GoogleGateways;
use l0000r_server::{AppState, FormCaching, HttpCaching, app_with};
use serde_json::{Value, json};
use tower::ServiceExt;

/// Accepts `good-token` as user `u1` and remembers every token it was shown.
#[derive(Default)]
struct Verifier {
    seen: Mutex<Vec<String>>,
}

#[async_trait]
impl TokenVerifier for Verifier {
    async fn verify(&self, token: &str) -> Result<AuthContext, AuthError> {
        self.seen.lock().unwrap().push(token.to_owned());
        match token {
            "good-token" => Ok(AuthContext { uid: Some("u1".to_owned()) }),
            "auth-down" => Err(AuthError::unavailable("undefined", "timed out")),
            _ => Err(AuthError::rejected("401", "invalid token")),
        }
    }
}

struct Server {
    app: Router,
    verifier: Arc<Verifier>,
    _static_dir: tempfile::TempDir,
}

const GATEWAY: &str = "api-run@graffiticode.iam.gserviceaccount.com";
const REVISION: &str = "l0000-00042-abc";

/// A throwaway RS256 key standing in for Google's ID-token signing key.
struct GoogleKey {
    encoding: EncodingKey,
    jwk: Value,
}

impl GoogleKey {
    fn generate() -> Self {
        let pair = RsaKeyPair::generate(KeySize::Rsa2048).unwrap();
        let public = pair.public_key();
        let number = |bytes: &[u8]| URL_SAFE_NO_PAD.encode(bytes);
        let jwk = json!({
            "kty": "RSA", "kid": "g1", "alg": "RS256", "use": "sig",
            "n": number(public.modulus().big_endian_without_leading_zero()),
            "e": number(public.exponent().big_endian_without_leading_zero()),
        });
        // PKCS#8 wraps the PKCS#1 key the signer wants in a fixed 26-byte header.
        let pkcs8 = AsDer::<aws_lc_rs::encoding::Pkcs8V1Der>::as_der(&pair).unwrap();
        Self { encoding: EncodingKey::from_rsa_der(&pkcs8.as_ref()[26..]), jwk }
    }

    /// An ID token as Google issues one for a service account, with `claims` laid over it.
    fn id_token(&self, claims: Value) -> String {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
        let mut all = json!({
            "iss": "https://accounts.google.com", "aud": "urn:graffiticode:0000", "iat": now, "exp": now + 3600,
            "email": GATEWAY, "email_verified": true,
        });
        all.as_object_mut().unwrap().extend(claims.as_object().unwrap().clone());
        let header = Header { kid: Some("g1".to_owned()), ..Header::new(Algorithm::RS256) };
        jsonwebtoken::encode(&header, &all, &self.encoding).unwrap()
    }
}

static GOOGLE: std::sync::LazyLock<GoogleKey> = std::sync::LazyLock::new(GoogleKey::generate);

fn server() -> Server {
    server_for(Compiler::new(L0000))
}

fn server_for(compiler: Compiler) -> Server {
    server_with(compiler, HttpCaching::default())
}

fn server_with(compiler: Compiler, caching: HttpCaching) -> Server {
    server_configured(compiler, caching, false)
}

fn server_configured(compiler: Compiler, caching: HttpCaching, system_preview_direct: bool) -> Server {
    server_built(compiler, caching, system_preview_direct, l0000r_server::REQUEST_ROOM)
}

fn server_built(compiler: Compiler, caching: HttpCaching, system_preview_direct: bool, request_room: usize) -> Server {
    let static_dir = tempfile::tempdir().unwrap();
    std::fs::write(static_dir.path().join("index.html"), "<!doctype html><title>form</title>").unwrap();
    std::fs::write(static_dir.path().join("schema.json"), r#"{"type":"object"}"#).unwrap();
    std::fs::create_dir(static_dir.path().join("assets")).unwrap();
    std::fs::write(static_dir.path().join("assets/index-abc123.js"), "console.log(1)").unwrap();
    let verifier = Arc::new(Verifier::default());
    let revision = RevisionIdentity {
        revision: Some(REVISION.to_owned()),
        image_digest: Some(format!("sha256:{}", "1".repeat(64))),
    };
    let keys = serde_json::from_value(json!({ "keys": [GOOGLE.jwk] })).unwrap();
    let state = AppState {
        compiler: compiler.with_revision(revision),
        verifier: verifier.clone(),
        gateways: Arc::new(GoogleGateways::with_keys("0000", &[GATEWAY.to_owned()], keys)),
        system_preview_direct,
        revision: Some(REVISION.to_owned()),
        request_room,
        pool: l0000r_server::pool::Pool::new(1 << 40),
        lexicon: graffiticode_l0000::Lexicon::base_json().into(),
    };
    Server { app: app_with(state, static_dir.path(), caching), verifier, _static_dir: static_dir }
}

struct Reply {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|err| panic!("{err}: {:?}", self.text()))
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

async fn send(app: &Router, request: Request<Body>) -> Reply {
    let response = app.clone().oneshot(request).await.unwrap();
    let (parts, body) = response.into_parts();
    Reply { status: parts.status, headers: parts.headers, body: body.collect().await.unwrap().to_bytes().to_vec() }
}

async fn get(app: &Router, uri: &str) -> Reply {
    send(app, Request::get(uri).body(Body::empty()).unwrap()).await
}

fn post_compile(uri: &str) -> axum::http::request::Builder {
    Request::post(uri).header(header::CONTENT_TYPE, "application/json")
}

async fn compile(app: &Router, body: Value) -> Reply {
    send(app, post_compile("/compile").body(Body::from(body.to_string())).unwrap()).await
}

/// `add 1 2..`
fn add_1_2() -> Value {
    json!({
        "2": { "tag": "NUM", "elts": ["1"] }, "3": { "tag": "NUM", "elts": ["2"] },
        "6": { "tag": "ADD", "elts": [2, 3] }, "7": { "tag": "EXPRS", "elts": [6] },
        "8": { "tag": "PROG", "elts": [7] }, "root": 8,
    })
}

/// `data {}..`
fn data_program() -> Value {
    json!({
        "1": { "tag": "RECORD", "elts": [] }, "2": { "tag": "DATA", "elts": [1] },
        "3": { "tag": "EXPRS", "elts": [2] }, "4": { "tag": "PROG", "elts": [3] }, "root": 4,
    })
}

#[tokio::test]
async fn the_root_is_a_health_check() {
    let reply = get(&server().app, "/").await;
    assert_eq!((reply.status, reply.text().as_str()), (StatusCode::OK, "OK"));
}

#[tokio::test]
async fn compile_returns_the_data_envelope() {
    let reply = compile(&server().app, json!({ "code": add_1_2(), "data": {} })).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json(), json!({ "data": 3, "errors": [] }));
}

#[tokio::test]
async fn compile_reads_upstream_data_bare_or_enveloped() {
    let server = server();
    for data in [json!({ "x": 1 }), json!({ "data": { "x": 1 }, "errors": [] })] {
        let reply = compile(&server.app, json!({ "code": data_program(), "data": data })).await;
        assert_eq!(reply.json(), json!({ "data": { "x": 1 }, "errors": [] }));
    }
}

async fn interpret(app: &Router, body: Value) -> Reply {
    send(app, post_compile("/interpret").body(Body::from(body.to_string())).unwrap()).await
}

// B1 (docs/graffiticode-interpreter-plan.md): the model form, and the interpreter pass.
#[tokio::test]
async fn compile_returns_a_model_only_when_asked() {
    let server = server();
    let reply = compile(&server.app, json!({ "code": data_program(), "data": {}, "form": "model" })).await;
    assert_eq!(reply.status, StatusCode::OK);
    let body = reply.json();
    assert_eq!(body["errors"], json!([]));
    assert_eq!((body["model"]["lang"].clone(), body["model"]["kind"].clone()), (json!("0000"), json!("plan")));
    assert_eq!(body["model"]["program"], data_program());
    assert_eq!(body["revision"], json!(REVISION));
    // Asked for nothing, or for null: today's envelope.
    let reply = compile(&server.app, json!({ "code": data_program(), "data": { "x": 1 }, "form": null })).await;
    assert_eq!(reply.json(), json!({ "data": { "x": 1 }, "errors": [] }));
    assert_eq!(
        compile(&server.app, json!({ "code": data_program(), "data": {}, "form": "value" })).await.status,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn interpreting_a_model_answers_as_compiling_its_program_does() {
    let server = server();
    for (code, input) in [
        (add_1_2(), json!({})),
        (data_program(), json!({ "x": 1 })),
        (data_program(), json!({ "data": { "x": 1 }, "errors": [] })),
    ] {
        let model =
            compile(&server.app, json!({ "code": code, "data": {}, "form": "model" })).await.json()["model"].clone();
        let compiled = compile(&server.app, json!({ "code": code, "data": input })).await;
        for mode in [json!(null), json!("evaluate"), json!("present")] {
            let interpreted = interpret(&server.app, json!({ "model": model, "input": input, "mode": mode })).await;
            // The same envelope, plus the revision that answered (the API's stage cache key).
            let mut body = interpreted.json();
            assert_eq!(body["revision"], json!(REVISION), "{code} {input} {mode}");
            body.as_object_mut().unwrap().remove("revision");
            assert_eq!(
                (interpreted.status, graffiticode_l0000::json_text(&body)),
                (compiled.status, compiled.text()),
                "{code} {input} {mode}"
            );
        }
    }
}

// C7 D2 (docs/c7-l0000-interpreter-plan.md): a bare `null` input. `/compile` refuses it, as it
// always has; `/interpret` evaluates the program with the input unbound, so `data` gives its
// argument and a program's own diagnostics are reported as for any input. The one allowance in
// C7's parity criteria.
#[tokio::test]
async fn a_bare_null_input_is_refused_by_compile_and_interpreted_unbound() {
    let server = server();
    // `data {a: 1}..`
    let data_a = json!({
        "2": { "tag": "TAG", "elts": ["a"] }, "3": { "tag": "NUM", "elts": ["1"] },
        "9": { "tag": "BINDING", "elts": [2, 3] }, "10": { "tag": "RECORD", "elts": [9] },
        "11": { "tag": "DATA", "elts": [10] }, "13": { "tag": "EXPRS", "elts": [11] },
        "14": { "tag": "PROG", "elts": [13] }, "root": 14,
    });
    // `json "{oops"..`
    let bad_json = json!({
        "1": { "tag": "STR", "elts": ["{oops"] }, "2": { "tag": "JSON", "elts": [1] },
        "3": { "tag": "EXPRS", "elts": [2] }, "4": { "tag": "PROG", "elts": [3] }, "root": 4,
    });
    for code in [&data_a, &bad_json] {
        let refused = compile(&server.app, json!({ "code": code, "data": null })).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    }
    let answer = |code: &Value| {
        let code = code.clone();
        let app = server.app.clone();
        async move {
            let model =
                compile(&app, json!({ "code": code, "data": {}, "form": "model" })).await.json()["model"].clone();
            let mut out = Vec::new();
            for mode in ["evaluate", "present"] {
                let mut body = interpret(&app, json!({ "model": model, "input": null, "mode": mode })).await.json();
                body.as_object_mut().unwrap().remove("revision");
                out.push(body);
            }
            out
        }
    };
    for body in answer(&data_a).await {
        assert_eq!(body, json!({ "data": { "a": 1 }, "errors": [] }));
    }
    // The same diagnostic as the program gives for any other input.
    let with_input = compile(&server.app, json!({ "code": bad_json, "data": {} })).await.json();
    for body in answer(&bad_json).await {
        assert_eq!(body, with_input);
        assert_eq!(body["data"], Value::Null);
        assert!(body["errors"][0]["message"].as_str().unwrap().starts_with("Error in JSON operation"));
    }
}

// B6 (docs/b6-command-repair-plan.md decision 6): `materialize` takes the stage's records, and
// only a language that materializes runs it. No request can ask for the replay mode itself.
#[tokio::test]
async fn materialize_needs_records_and_a_language_that_replays() {
    let server = server();
    let model =
        compile(&server.app, json!({ "code": add_1_2(), "data": {}, "form": "model" })).await.json()["model"].clone();
    let recorded = json!({ "completed": { "x:1": { "argd": "d", "result": {} } }, "blocked": [] });
    for body in [
        json!({ "model": model, "input": {}, "operation": "materialize" }),
        json!({ "model": model, "input": {}, "recorded": recorded }),
        json!({ "model": model, "input": {}, "operation": "materialize", "recorded": { "completed": { "x:1": {} } } }),
        json!({ "model": model, "input": {}, "operation": "materialize", "recorded": { "other": [] } }),
        json!({ "model": model, "input": {}, "mode": "replay" }),
        json!({ "model": model, "input": {}, "operation": "replay" }),
    ] {
        assert_eq!(interpret(&server.app, body.clone()).await.status, StatusCode::BAD_REQUEST, "{body}");
    }
    let reply = interpret(
        &server.app,
        json!({ "model": model, "input": {}, "operation": "materialize", "recorded": recorded }),
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK);
    let body = reply.json();
    assert_eq!(body["errors"][0]["code"], "materialize-unsupported");
    // A replay's answer is never cached.
    assert_eq!(body["cache"], json!(false));
}

#[tokio::test]
async fn interpret_refuses_what_isn_t_a_model_or_a_mode() {
    let server = server();
    let model =
        compile(&server.app, json!({ "code": add_1_2(), "data": {}, "form": "model" })).await.json()["model"].clone();
    let mut tampered = model.clone();
    tampered["program"]["root"] = json!(2);
    for body in [
        json!({ "input": {} }),
        json!({ "model": model }),
        json!({ "model": tampered, "input": {} }),
        json!({ "model": { "kind": "plan" }, "input": {} }),
        json!({ "model": model, "input": {}, "mode": "render" }),
    ] {
        assert_eq!(interpret(&server.app, body.clone()).await.status, StatusCode::BAD_REQUEST, "{body}");
    }
    // Relabelled with its old digest, a model is malformed: the digest binds its language.
    let relabelled =
        json!({ "lang": "0158", "kind": model["kind"], "digest": model["digest"], "program": model["program"] });
    assert_eq!(
        interpret(&server.app, json!({ "model": relabelled, "input": {} })).await.status,
        StatusCode::BAD_REQUEST
    );
    // A well-formed model from another language is refused as a mismatch.
    let other =
        graffiticode_l0000::Model::new("0158", graffiticode_l0000::ModelKind::Plan(model["program"].clone())).to_json();
    let reply = interpret(&server.app, json!({ "model": other, "input": {} })).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json()["errors"][0]["code"], "model-language-mismatch");
    let reply = interpret(&server.app, json!({ "model": model, "input": {}, "auth": "bad-token" })).await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn compile_errors_come_back_in_the_envelope() {
    // `add 1..` as the parser reports it.
    let code = json!({
        "4": { "tag": "NUM", "elts": ["3"] }, "5": { "tag": "NUM", "elts": ["0"] },
        "6": { "tag": "STR", "elts": ["Too few arguments for ADD. Expected 2."] },
        "7": { "tag": "ERROR", "elts": [6, 5, 4] }, "root": 7,
    });
    let reply = compile(&server().app, json!({ "code": code, "data": {} })).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        reply.json(),
        json!({ "data": null, "errors": [{ "message": "Too few arguments for ADD. Expected 2.", "from": 0, "to": 3 }] })
    );
}

#[tokio::test]
async fn a_malformed_ast_is_a_compile_error() {
    let reply = compile(&server().app, json!({ "code": { "root": 9 }, "data": {} })).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json()["errors"][0]["message"], "1001: Node ID 9 not found in pool.");
    assert_eq!(reply.json()["data"], Value::Null);
}

#[tokio::test]
async fn code_and_data_are_required() {
    let server = server();
    for body in
        [json!({}), json!({ "code": add_1_2() }), json!({ "data": {} }), json!({ "code": add_1_2(), "data": null })]
    {
        let reply = compile(&server.app, body).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST);
        // `error` stays the string it was; its reason and category are siblings (error
        // handling PR 2c).
        assert_eq!(
            reply.json(),
            json!({ "error": "Missing required parameters: code and data", "reason": "bad-request", "category": "malformed" })
        );
        assert!(reply.json()["error"].is_string());
    }
    let not_json = Request::post("/compile").header(header::CONTENT_TYPE, "application/json").body(Body::from("{"));
    assert_eq!(send(&server.app, not_json.unwrap()).await.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn an_anonymous_compile_never_consults_the_auth_service() {
    let server = server();
    let reply = compile(&server.app, json!({ "code": add_1_2(), "data": {} })).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert!(server.verifier.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_token_is_verified_wherever_it_is_sent() {
    let server = server();
    let body = json!({ "code": add_1_2(), "data": {} });
    let in_header =
        post_compile("/compile").header(header::AUTHORIZATION, "Bearer good-token").body(Body::from(body.to_string()));
    assert_eq!(send(&server.app, in_header.unwrap()).await.json()["data"], 3);

    let in_query = post_compile("/compile?access_token=good-token").body(Body::from(body.to_string()));
    assert_eq!(send(&server.app, in_query.unwrap()).await.json()["data"], 3);

    let reply = compile(&server.app, json!({ "code": add_1_2(), "data": {}, "auth": "good-token" })).await;
    assert_eq!(reply.json()["data"], 3);
    assert_eq!(*server.verifier.seen.lock().unwrap(), ["good-token", "good-token", "good-token"]);
}

#[tokio::test]
async fn a_rejected_token_is_unauthorized() {
    let reply = compile(&server().app, json!({ "code": add_1_2(), "data": {}, "auth": "bad-token" })).await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    // Its reason and category inside the error object, beside its code and message (PR 2c).
    assert_eq!(
        reply.json(),
        json!({ "status": "error", "error": {
            "code": 401, "message": "401 - invalid token", "reason": "bad-token", "category": "authentication",
        } })
    );
}

#[tokio::test]
async fn a_token_the_auth_service_couldn_t_judge_is_a_503_not_a_401() {
    let reply = compile(&server().app, json!({ "code": add_1_2(), "data": {}, "auth": "auth-down" })).await;
    assert_eq!(reply.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(reply.json()["error"]["code"], 503);
    assert_eq!(
        (&reply.json()["error"]["reason"], &reply.json()["error"]["category"]),
        (&json!("unavailable"), &json!("unavailable"))
    );
}

#[tokio::test]
async fn the_lexicon_is_served_as_lexicon_json_only() {
    let server = server();
    let reply = get(&server.app, "/lexicon.json").await;
    assert_eq!(reply.status, StatusCode::OK);
    // As Express serves the file in the TypeScript servers.
    assert_eq!(reply.headers[header::CONTENT_TYPE], "application/json; charset=UTF-8");
    assert_eq!(reply.json()["add"]["name"], "ADD");
    // The lexicon.js alias is gone: no client requested it in the 14 days before (2026-10-29).
    assert_eq!(get(&server.app, "/lexicon.js").await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn static_assets_and_the_form_are_public() {
    let server = server();
    let schema = get(&server.app, "/schema.json").await;
    assert_eq!((schema.status, schema.json()), (StatusCode::OK, json!({ "type": "object" })));

    let asset = get(&server.app, "/assets/index-abc123.js").await;
    assert_eq!((asset.status, asset.text().as_str()), (StatusCode::OK, "console.log(1)"));

    let form = get(&server.app, "/form?id=abc&access_token=bad-token").await;
    assert_eq!(form.status, StatusCode::OK);
    assert!(form.text().contains("<title>form</title>"));
    assert!(form.headers[header::CONTENT_TYPE].to_str().unwrap().starts_with("text/html"));
    assert!(server.verifier.seen.lock().unwrap().is_empty());

    assert_eq!(get(&server.app, "/missing.json").await.status, StatusCode::NOT_FOUND);
    // A directory is not an index page: `/` stays the health check and nothing else lists.
    assert_eq!(get(&server.app, "/assets/").await.status, StatusCode::NOT_FOUND);
    assert_eq!(get(&server.app, "/../Cargo.toml").await.status, StatusCode::NOT_FOUND);
}

// P4: a language's caching matches its TypeScript server's, so switching its routing changes no
// response header.
#[tokio::test]
async fn by_default_static_files_carry_express_s_headers() {
    let server = server();
    for (uri, content_type) in [
        ("/form", "text/html; charset=UTF-8"),
        ("/schema.json", "application/json; charset=UTF-8"),
        ("/lexicon.json", "application/json; charset=UTF-8"),
        ("/assets/index-abc123.js", "text/javascript; charset=UTF-8"),
    ] {
        let reply = get(&server.app, uri).await;
        assert_eq!(reply.status, StatusCode::OK, "{uri}");
        assert_eq!(reply.headers[header::CACHE_CONTROL], "public, max-age=0", "{uri}");
        assert_eq!(reply.headers[header::CONTENT_TYPE], content_type, "{uri}");
    }
    // A miss is never marked, and the routes that compute an answer are left as they are.
    assert!(get(&server.app, "/missing.json").await.headers.get(header::CACHE_CONTROL).is_none());
    let compiled = compile(&server.app, json!({ "code": add_1_2(), "data": {} })).await;
    assert!(compiled.headers.get(header::CACHE_CONTROL).is_none());
    assert_eq!(compiled.headers[header::CONTENT_TYPE], "application/json");
}

#[tokio::test]
async fn a_language_can_keep_its_form_from_being_cached() {
    let no_cache =
        server_with(Compiler::new(L0000), HttpCaching { form: FormCaching::NoCache, immutable_assets: false });
    let form = get(&no_cache.app, "/form?id=abc").await;
    assert_eq!(form.headers[header::CACHE_CONTROL], "no-cache");
    assert!(form.headers.get("cdn-cache-control").is_none());

    let no_store =
        server_with(Compiler::new(L0000), HttpCaching { form: FormCaching::NoStore, immutable_assets: false });
    let form = get(&no_store.app, "/form").await;
    assert_eq!(form.status, StatusCode::OK);
    assert_eq!(form.headers[header::CACHE_CONTROL], "no-store, no-cache, must-revalidate");
    assert_eq!(form.headers["cdn-cache-control"], "no-store");
    assert_eq!(form.headers["cloudflare-cdn-cache-control"], "no-store");
    // Only the form; other files keep Express's default.
    assert_eq!(get(&no_store.app, "/schema.json").await.headers[header::CACHE_CONTROL], "public, max-age=0");
}

#[tokio::test]
async fn hashed_assets_are_immutable_and_a_miss_is_never_marked() {
    let server = server_with(Compiler::new(L0000), HttpCaching { form: FormCaching::NoStore, immutable_assets: true });
    let asset = get(&server.app, "/assets/index-abc123.js").await;
    assert_eq!(asset.status, StatusCode::OK);
    assert_eq!(asset.headers[header::CACHE_CONTROL], "public, max-age=31536000, immutable");
    let missing = get(&server.app, "/assets/index-gone.js").await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
    assert!(missing.headers.get(header::CACHE_CONTROL).is_none());
    // Not under /assets/: Express's default.
    assert_eq!(get(&server.app, "/schema.json").await.headers[header::CACHE_CONTROL], "public, max-age=0");
}

#[tokio::test]
async fn every_response_can_be_embedded_cross_origin() {
    let server = server();
    for uri in ["/", "/form", "/schema.json", "/lexicon.json"] {
        let reply = send(
            &server.app,
            Request::get(uri).header(header::ORIGIN, "https://claude.ai").body(Body::empty()).unwrap(),
        )
        .await;
        assert_eq!(reply.headers["cross-origin-resource-policy"], "cross-origin", "{uri}");
        assert_eq!(reply.headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*", "{uri}");
    }
    let body = json!({ "code": add_1_2(), "data": {} });
    let reply = send(
        &server.app,
        post_compile("/compile")
            .header(header::ORIGIN, "https://console.graffiticode.org")
            .body(Body::from(body.to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(reply.headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
}

#[tokio::test]
async fn a_browser_preflight_is_answered() {
    let preflight = Request::options("/compile")
        .header(header::ORIGIN, "https://console.graffiticode.org")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type, authorization")
        .body(Body::empty())
        .unwrap();
    let reply = send(&server().app, preflight).await;
    assert!(reply.status.is_success(), "{}", reply.status);
    assert_eq!(reply.headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    assert!(reply.headers.contains_key(header::ACCESS_CONTROL_ALLOW_METHODS));
    assert!(reply.headers.contains_key(header::ACCESS_CONTROL_ALLOW_HEADERS));
}

#[tokio::test]
async fn plain_http_behind_a_proxy_is_sent_to_https() {
    let server = server();
    let forwarded = |host: &str, proto: &str| {
        Request::get("/form?id=1")
            .header(header::HOST, host)
            .header("x-forwarded-proto", proto)
            .body(Body::empty())
            .unwrap()
    };
    let reply = send(&server.app, forwarded("l0000.graffiticode.org", "http")).await;
    assert_eq!(reply.status, StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(reply.headers[header::LOCATION], "https://l0000.graffiticode.org/form?id=1");

    assert_eq!(send(&server.app, forwarded("l0000.graffiticode.org", "https")).await.status, StatusCode::OK);
    assert_eq!(send(&server.app, forwarded("localhost:50000", "http")).await.status, StatusCode::OK);
}

async fn preflight(app: &Router, caller: Option<&str>, body: Value) -> Reply {
    let mut request = Request::post("/preflight").header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = caller {
        request = request.header("x-caller-identity", token);
    }
    send(app, request.body(Body::from(body.to_string())).unwrap()).await
}

#[tokio::test]
async fn preflight_answers_the_gateway_with_the_stage_manifest() {
    let gateway = GOOGLE.id_token(json!({}));
    let request =
        json!({ "stage": "s1", "lang": "L0000", "code": add_1_2(), "config": { "a": 1 }, "options": { "b": 2 } });
    let reply = preflight(&server().app, Some(&gateway), request).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        reply.json(),
        json!({
            "status": "success",
            "data": { "manifest": {
                "stage": "s1", "lang": "0000",
                "sourceDigest": args_digest(&add_1_2()), "programDigest": args_digest(&add_1_2()),
                // The request's config is hashed, never its options, so preflight and compile agree.
                "optionsDigest": args_digest(&json!({ "a": 1 })),
                "revision": REVISION, "imageDigest": format!("sha256:{}", "1".repeat(64)),
                "registryVersion": 0, "requiredFunctions": [],
            } },
        })
    );

    // With no config, the options are the empty options, whatever else the request carries.
    let request = json!({ "stage": "s0", "code": add_1_2(), "options": { "a": 1 } });
    let reply = preflight(&server().app, Some(&format!("Bearer {gateway}")), request).await;
    assert_eq!(reply.json()["data"]["manifest"]["optionsDigest"], args_digest(&json!({})));
}

#[tokio::test]
async fn preflight_reports_a_program_that_would_not_compile() {
    let code = json!({
        "4": { "tag": "NUM", "elts": ["3"] }, "5": { "tag": "NUM", "elts": ["0"] },
        "6": { "tag": "STR", "elts": ["Too few arguments for ADD. Expected 2."] },
        "7": { "tag": "ERROR", "elts": [6, 5, 4] }, "root": 7,
    });
    let reply =
        preflight(&server().app, Some(&GOOGLE.id_token(json!({}))), json!({ "stage": "s0", "code": code })).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json()["data"]["errors"][0]["message"], "Too few arguments for ADD. Expected 2.");
    assert_eq!(reply.json()["data"].get("manifest"), None);
}

#[tokio::test]
async fn preflight_is_for_the_gateway_only() {
    let server = server();
    let impostor = GoogleKey::generate();
    let unsigned = {
        let part = |value: Value| URL_SAFE_NO_PAD.encode(value.to_string());
        let claims = json!({
            "email": GATEWAY, "email_verified": true, "aud": "urn:graffiticode:0000",
            "iss": "https://accounts.google.com",
        });
        format!("{}.{}.", part(json!({ "alg": "none" })), part(claims))
    };
    let past = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() - 10;
    for (who, token, status, reason) in [
        ("an anonymous caller", None, 401, "caller-rejected"),
        (
            "another service account",
            Some(GOOGLE.id_token(json!({ "email": "l0176-run@graffiticode.iam.gserviceaccount.com" }))),
            403,
            "route-not-allowed-for-caller",
        ),
        (
            "an unverified email",
            Some(GOOGLE.id_token(json!({ "email_verified": false }))),
            403,
            "route-not-allowed-for-caller",
        ),
        (
            "another language's audience",
            Some(GOOGLE.id_token(json!({ "aud": "urn:graffiticode:0176" }))),
            401,
            "caller-rejected",
        ),
        ("another issuer", Some(GOOGLE.id_token(json!({ "iss": "https://example.test" }))), 401, "caller-rejected"),
        ("an expired token", Some(GOOGLE.id_token(json!({ "exp": past }))), 401, "caller-rejected"),
        ("a token signed by someone else", Some(impostor.id_token(json!({}))), 401, "caller-rejected"),
        ("an unsigned token", Some(unsigned), 401, "caller-rejected"),
    ] {
        let reply = preflight(&server.app, token.as_deref(), json!({ "stage": "s1", "code": add_1_2() })).await;
        assert_eq!(reply.status.as_u16(), status, "{who}");
        assert_eq!(
            reply.json(),
            json!({
                "status": "error", "data": null,
                "error": {
                    "code": status, "message": "preflight is for the gateway only", "reason": reason,
                    "category": if status == 401 { "authentication" } else { "permission" },
                },
            }),
            "{who}"
        );
        assert_eq!(reply.headers[header::CACHE_CONTROL], "no-store", "{who}");
    }

    // The identity is read from its own header: the same token as a bearer token is no identity.
    let bearer = Request::post("/preflight")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, format!("Bearer {}", GOOGLE.id_token(json!({}))))
        .body(Body::from(json!({ "stage": "s1", "code": add_1_2() }).to_string()));
    assert_eq!(send(&server.app, bearer.unwrap()).await.status, StatusCode::UNAUTHORIZED);
    // Preflight reads no user token.
    assert!(server.verifier.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn preflight_refuses_a_malformed_request_or_another_languages_program() {
    let server = server();
    let gateway = GOOGLE.id_token(json!({}));
    for (body, message) in [
        (json!({ "stage": "first", "code": add_1_2() }), "preflight needs { stage, lang, code, config? }"),
        (json!({ "stage": "s1234", "code": add_1_2() }), "preflight needs { stage, lang, code, config? }"),
        (json!({ "stage": "s1" }), "preflight needs { stage, lang, code, config? }"),
        (json!({ "stage": "s1", "code": [] }), "preflight needs { stage, lang, code, config? }"),
        (json!({ "stage": "s1", "lang": "0176", "code": add_1_2() }), "this compiler is 0000, not 0176"),
    ] {
        let reply = preflight(&server.app, Some(&gateway), body).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST);
        assert_eq!(
            reply.json()["error"],
            json!({ "code": 400, "message": message, "reason": "bad-request", "category": "malformed" })
        );
    }
}

#[tokio::test]
async fn a_planned_stage_reports_the_revision_that_answered() {
    let server = server();
    // No policy is configured here, so the stage is refused; the revision is reported anyway.
    let planned = json!({ "code": add_1_2(), "data": {}, "stage": "s0", "admissionToken": "adm" });
    let reply = compile(&server.app, planned).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        reply.json(),
        json!({
            "data": null,
            "errors": [{
                "message": "This compiler can't run an admitted plan: no permission service is configured.",
                "from": -1, "to": -1,
            }],
            "revision": REVISION,
        })
    );
    // An ordinary compile carries neither a revision nor effects.
    let reply = compile(&server.app, json!({ "code": add_1_2(), "data": {} })).await;
    assert_eq!(reply.json(), json!({ "data": 3, "errors": [] }));
}

/// A language whose output expires (L0176's signed previews) says so, so nothing caches it.
#[tokio::test]
async fn a_language_whose_output_expires_says_it_must_not_be_cached() {
    struct Expiring;
    impl graffiticode_l0000::Dialect for Expiring {
        fn lang_id(&self) -> &str {
            "0000"
        }

        fn cacheable(&self) -> bool {
            false
        }
    }
    let ok = compile(&server_for(Compiler::new(Expiring)).app, json!({ "code": add_1_2(), "data": {} })).await;
    assert_eq!(ok.text(), r#"{"data":3,"errors":[],"cache":false}"#);
    let ordinary = compile(&server().app, json!({ "code": add_1_2(), "data": {} })).await;
    assert_eq!(ordinary.json().get("cache"), None);
}

/// A dialect that restricts a result (C3: L0185's fetched data is `shared` until it expires)
/// has its class and expiry in the envelope; an unrestricted result's envelope is unchanged; and
/// a language whose output must not be cached at all still says only that.
#[tokio::test]
async fn a_restricted_result_carries_its_cache_class_and_expiry() {
    use graffiticode_l0000::{CacheClass, Evaluator, NodeId, Op, Value as GcValue};
    struct Restricting {
        cacheable: bool,
    }
    #[async_trait]
    impl graffiticode_l0000::Dialect for Restricting {
        fn lang_id(&self) -> &str {
            "0000"
        }
        fn overrides(&self, op: &Op) -> bool {
            *op == Op::Add
        }
        async fn eval(&self, cx: &mut Evaluator<'_>, _: NodeId, _: &Op, _: &[NodeId]) -> Option<GcValue> {
            // Two restrictions in one compile: the stricter class and the earlier expiry win.
            cx.exec().restrict(CacheClass::Shared, Some(2_000));
            cx.exec().restrict(CacheClass::Immutable, Some(1_000));
            None // the kernel's own ADD computes the value
        }
        fn cacheable(&self) -> bool {
            self.cacheable
        }
    }
    let restricted = compile(
        &server_for(Compiler::new(Restricting { cacheable: true })).app,
        json!({ "code": add_1_2(), "data": {} }),
    )
    .await;
    assert_eq!(restricted.text(), r#"{"data":3,"errors":[],"cache":"shared","expiresAt":1000}"#);
    let ordinary = compile(&server().app, json!({ "code": add_1_2(), "data": {} })).await;
    assert_eq!(ordinary.text(), r#"{"data":3,"errors":[]}"#);
    let never = compile(
        &server_for(Compiler::new(Restricting { cacheable: false })).app,
        json!({ "code": add_1_2(), "data": {} }),
    )
    .await;
    assert_eq!(never.text(), r#"{"data":3,"errors":[],"cache":false}"#);
}

/// The mode reaches the dialect (C6 part 2): `present` for `/compile`, the request's for
/// `/interpret`, through the kernel's evaluation of a plan the dialect doesn't interpret itself.
/// A dialect cacheable in `evaluate` only answers `cache: false` to every `/compile` and
/// `present`, a compile error included, and nothing to `evaluate`.
#[tokio::test]
async fn the_mode_reaches_the_dialect_and_decides_the_cache() {
    use graffiticode_l0000::{Evaluator, Mode, NodeId, Op, Value as GcValue};
    struct SignsInPresent;
    #[async_trait]
    impl graffiticode_l0000::Dialect for SignsInPresent {
        fn lang_id(&self) -> &str {
            "0000"
        }
        fn overrides(&self, op: &Op) -> bool {
            *op == Op::Add
        }
        async fn eval(&self, cx: &mut Evaluator<'_>, _: NodeId, _: &Op, _: &[NodeId]) -> Option<GcValue> {
            let mode = match cx.exec().mode() {
                Mode::Evaluate => "evaluate",
                Mode::Present => "present",
                Mode::Replay => "replay",
            };
            Some(GcValue::from_json(&json!(mode)))
        }
        fn cacheable(&self) -> bool {
            false
        }
        fn cacheable_in(&self, mode: Mode) -> bool {
            mode == Mode::Evaluate
        }
    }
    let server = server_for(Compiler::new(SignsInPresent));
    let compiled = compile(&server.app, json!({ "code": add_1_2(), "data": {} })).await;
    assert_eq!(compiled.text(), r#"{"data":"present","errors":[],"cache":false}"#);
    let model =
        compile(&server.app, json!({ "code": add_1_2(), "data": {}, "form": "model" })).await.json()["model"].clone();
    assert_eq!(model["kind"], "plan");
    for (mode, expected) in [
        (json!(null), json!({ "data": "evaluate", "errors": [], "revision": REVISION })),
        (json!("evaluate"), json!({ "data": "evaluate", "errors": [], "revision": REVISION })),
        (json!("present"), json!({ "data": "present", "errors": [], "cache": false, "revision": REVISION })),
    ] {
        let reply = interpret(&server.app, json!({ "model": model, "input": {}, "mode": mode })).await;
        assert_eq!(reply.json(), expected, "{mode}");
    }
    // An error is decided by its mode too: the legacy API reads anything but `cache: false` as
    // permanent.
    let error = compile(&server.app, json!({ "code": { "root": 9 }, "data": {} })).await.json();
    assert_eq!((error["data"].clone(), error["cache"].clone()), (Value::Null, json!(false)));
    let other =
        graffiticode_l0000::Model::new("0158", graffiticode_l0000::ModelKind::Plan(model["program"].clone())).to_json();
    for (mode, cache) in [("present", Some(json!(false))), ("evaluate", None)] {
        let reply = interpret(&server.app, json!({ "model": other, "input": {}, "mode": mode })).await.json();
        assert_eq!(reply["errors"][0]["code"], "model-language-mismatch");
        assert_eq!(reply.get("cache").cloned(), cache, "{mode}");
    }
}

/// The response writes numbers as the TypeScript servers do.
#[tokio::test]
async fn a_large_number_is_written_as_javascript_writes_it() {
    let code = json!({ "1": { "tag": "NUM", "elts": ["12345678901234567890"] }, "2": { "tag": "EXPRS", "elts": [1] },
        "3": { "tag": "PROG", "elts": [2] }, "root": 3 });
    let reply = compile(&server().app, json!({ "code": code, "data": {} })).await;
    assert_eq!(reply.text(), r#"{"data":12345678901234567000,"errors":[]}"#);
}

#[tokio::test]
async fn egress_reports_whether_the_proxy_is_in_use() {
    // The route reads the process environment; the test runs without a proxy.
    let server = server();
    let reply = get(&server.app, "/egress").await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        reply.json()["installed"],
        json!(std::env::var("HTTPS_PROXY").is_ok() || std::env::var("HTTP_PROXY").is_ok())
    );
    // The report itself, for an environment with the proxy (the deploy CLI's candidate check
    // compares httpsProxy with the service's network.proxy).
    let env = l0000r_server::egress::EgressEnv::from_lookup(|name| {
        (name == "HTTPS_PROXY").then(|| "http://10.8.0.2:3128".to_string())
    });
    assert_eq!(
        l0000r_server::egress_report(&env),
        json!({ "installed": true, "httpsProxy": "http://10.8.0.2:3128", "httpProxy": null, "noProxy": "metadata.google.internal,169.254.169.254" })
    );
    let none = l0000r_server::egress::EgressEnv::from_lookup(|_| None);
    assert_eq!(l0000r_server::egress_report(&none)["installed"], json!(false));
    // A language that reports nothing about itself adds nothing.
    assert!(reply.json().get("language").is_none());
}

/// A language's own status (Dialect::status) rides on /egress, beside the proxy report.
#[tokio::test]
async fn egress_carries_what_a_language_reports_about_itself() {
    struct Reporting;
    #[async_trait]
    impl graffiticode_l0000::Dialect for Reporting {
        fn lang_id(&self) -> &str {
            "0000"
        }
        fn status(&self) -> Option<Value> {
            Some(json!({ "thumbnailBucket": "gc-evidence" }))
        }
    }
    let server = server_with(Compiler::new(Reporting), HttpCaching::default());
    let reply = get(&server.app, "/egress").await;
    assert_eq!(reply.json()["language"], json!({ "thumbnailBucket": "gc-evidence" }));
}

/// A dialect whose program's value is whether the server permitted the compile a system
/// session; `gated` makes its system sessions gateway-only, as L0176's are.
struct Permission {
    gated: bool,
}

#[async_trait]
impl graffiticode_l0000::Dialect for Permission {
    fn lang_id(&self) -> &str {
        "0000"
    }

    fn overrides(&self, op: &graffiticode_l0000::Op) -> bool {
        *op == graffiticode_l0000::Op::Prog
    }

    fn system_sessions_gateway_only(&self) -> bool {
        self.gated
    }

    async fn eval(
        &self,
        cx: &mut graffiticode_l0000::Evaluator<'_>,
        _id: graffiticode_l0000::NodeId,
        _op: &graffiticode_l0000::Op,
        _elts: &[graffiticode_l0000::NodeId],
    ) -> Option<graffiticode_l0000::Value> {
        Some(graffiticode_l0000::Value::Bool(cx.exec().system_session_permitted()))
    }
}

async fn permitted(app: &Router, caller: Option<&str>, body: Value) -> Value {
    let mut request = post_compile("/compile");
    if let Some(token) = caller {
        request = request.header("x-caller-identity", token);
    }
    send(app, request.body(Body::from(body.to_string())).unwrap()).await.json()["data"].clone()
}

#[tokio::test]
async fn a_gateway_only_dialect_permits_a_system_session_only_to_the_verified_gateway() {
    let app = server_for(Compiler::new(Permission { gated: true })).app;
    let body = json!({ "code": add_1_2(), "data": {} });
    let gateway = GOOGLE.id_token(json!({}));
    assert_eq!(permitted(&app, Some(&gateway), body.clone()).await, json!(true));
    // A direct caller, a genuine Google identity that isn't a gateway, and a wrong audience.
    assert_eq!(permitted(&app, None, body.clone()).await, json!(false));
    let stranger = GOOGLE.id_token(json!({ "email": "someone@example.com" }));
    assert_eq!(permitted(&app, Some(&stranger), body.clone()).await, json!(false));
    let elsewhere = GOOGLE.id_token(json!({ "aud": "urn:graffiticode:0176" }));
    assert_eq!(permitted(&app, Some(&elsewhere), body.clone()).await, json!(false));
    // Nothing in the body counts.
    let claimed = json!({ "code": add_1_2(), "data": {}, "systemSessionPermitted": true, "systemPreview": true });
    assert_eq!(permitted(&app, None, claimed).await, json!(false));
    // A compile with a connection never uses one, gateway or not.
    let connected = json!({ "code": add_1_2(), "data": {}, "connectionId": "conn-1" });
    assert_eq!(permitted(&app, Some(&gateway), connected).await, json!(false));
}

/// A dialect whose program's value is the preview context the server read (I3p).
struct Context;

#[async_trait]
impl graffiticode_l0000::Dialect for Context {
    fn lang_id(&self) -> &str {
        "0000"
    }

    fn overrides(&self, op: &graffiticode_l0000::Op) -> bool {
        *op == graffiticode_l0000::Op::Prog
    }

    fn system_sessions_gateway_only(&self) -> bool {
        true
    }

    async fn eval(
        &self,
        cx: &mut graffiticode_l0000::Evaluator<'_>,
        _id: graffiticode_l0000::NodeId,
        _op: &graffiticode_l0000::Op,
        _elts: &[graffiticode_l0000::NodeId],
    ) -> Option<graffiticode_l0000::Value> {
        Some(match cx.exec().preview_context() {
            Some(context) => graffiticode_l0000::Value::Str(context.to_owned()),
            None => graffiticode_l0000::Value::Null,
        })
    }
}

async fn context_read(app: &Router, caller: Option<&str>, context: Option<&str>, body: Value) -> Value {
    let mut request = post_compile("/compile");
    if let Some(token) = caller {
        request = request.header("x-caller-identity", token);
    }
    if let Some(context) = context {
        request = request.header("x-graffiticode-preview-context", context);
    }
    send(app, request.body(Body::from(body.to_string())).unwrap()).await.json()["data"].clone()
}

/// I3p: the preview context is the verified gateway's header, for a compile permitted a system
/// session; never the body's, a direct caller's, or a connected compile's.
#[tokio::test]
async fn the_preview_context_is_read_only_from_the_verified_gateways_header() {
    let app = server_for(Compiler::new(Context)).app;
    let body = json!({ "code": add_1_2(), "data": {} });
    let gateway = GOOGLE.id_token(json!({}));
    assert_eq!(context_read(&app, Some(&gateway), Some("ctx-1"), body.clone()).await, json!("ctx-1"));
    assert_eq!(context_read(&app, Some(&gateway), None, body.clone()).await, Value::Null);
    assert_eq!(context_read(&app, Some(&gateway), Some("  "), body.clone()).await, Value::Null);
    // A direct caller, or another audience's identity, forwards nothing.
    assert_eq!(context_read(&app, None, Some("ctx-1"), body.clone()).await, Value::Null);
    let elsewhere = GOOGLE.id_token(json!({ "aud": "urn:graffiticode:api" }));
    assert_eq!(context_read(&app, Some(&elsewhere), Some("ctx-1"), body.clone()).await, Value::Null);
    // Nothing in the body counts, gateway or not.
    let claimed = json!({ "code": add_1_2(), "data": {}, "previewContext": "ctx-body", "installation": "alpha" });
    assert_eq!(context_read(&app, Some(&gateway), None, claimed.clone()).await, Value::Null);
    assert_eq!(context_read(&app, None, None, claimed).await, Value::Null);
    // A compile with a connection opens no system session, so carries no context.
    let connected = json!({ "code": add_1_2(), "data": {}, "connectionId": "conn-1" });
    assert_eq!(context_read(&app, Some(&gateway), Some("ctx-1"), connected).await, Value::Null);
}

#[tokio::test]
async fn system_preview_direct_permits_any_direct_compile() {
    let app = server_configured(Compiler::new(Permission { gated: true }), HttpCaching::default(), true).app;
    assert_eq!(permitted(&app, None, json!({ "code": add_1_2(), "data": {} })).await, json!(true));
}

#[tokio::test]
async fn a_dialect_that_is_not_gateway_only_is_not_gated() {
    let app = server_for(Compiler::new(Permission { gated: false })).app;
    assert_eq!(permitted(&app, None, json!({ "code": add_1_2(), "data": {} })).await, json!(true));
}

// Request bodies: within the wire limit, and within the room their JSON takes once read.

async fn post_with(app: &Router, path: &str, content_type: Option<&str>, body: impl Into<Body>) -> Reply {
    let mut request = Request::post(path);
    if let Some(content_type) = content_type {
        request = request.header(header::CONTENT_TYPE, content_type);
    }
    send(app, request.body(body.into()).unwrap()).await
}

/// Exactly the content types `axum::Json` takes, malformed ones included.
#[tokio::test]
async fn a_body_is_taken_as_json_by_its_content_type_as_axum_takes_it() {
    let server = server();
    let axum = Router::new().route("/", axum::routing::post(|_: axum::Json<Value>| async {}));
    let body = json!({ "code": add_1_2(), "data": {} }).to_string();
    for content_type in [
        None,
        Some("application/json"),
        Some("application/json; charset=utf-8"),
        Some("application/json;charset=utf-8"),
        Some("Application/JSON"),
        Some("application/vnd.api+json"),
        Some("application/cloudevents+json; v=1"),
        Some("application/json; a=\"b c\""),
        Some(" application/json"),
        Some("application/json "),
        Some("text/json"),
        Some("text/plain"),
        Some("application/jsonx"),
        Some("application/json+"),
        Some("application/+json"),
        Some("application/x+json+xml"),
        Some("application/json;"),
        Some("application/json; charset"),
        Some("application/json, text/plain"),
        Some("application/ json"),
        Some("application /json"),
        Some("*/json"),
        Some("application/*"),
        Some("application/json; charset=\"utf-8"),
        Some("application/json;;a=b"),
        Some("application/json; a=b; a=c"),
        Some("application"),
        Some(""),
        Some("application/json\t"),
    ] {
        let reply = post_with(&server.app, "/compile", content_type, body.clone()).await;
        let ours = reply.status == StatusCode::OK;
        let theirs = post_with(&axum, "/", content_type, body.clone()).await.status == StatusCode::OK;
        assert_eq!(ours, theirs, "{content_type:?}");
        if !ours {
            assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{content_type:?}");
            assert_eq!(reply.json()["error"], "Missing required parameters: code and data");
        }
    }
    for text in ["", "{", "{} {}", "[1,]"] {
        let reply = post_with(&server.app, "/compile", Some("application/json"), text).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{text}");
    }
}

/// Tags, numbers and the order of fields come back as `serde_json` read them.
#[tokio::test]
async fn a_body_is_read_as_serde_json_reads_it() {
    let text = r#"{"code":CODE,"data":{"t":{"tag":"red"},"u":{"tag":"red","x":1},"z":1,"a":[0.1,1e300,1.0,-0,
        18446744073709551615,18446744073709551616,-9223372036854775809,2.5e-324,"\u00e9\n"]}}"#
        .replace("CODE", &data_program().to_string());
    let reply = post_with(&server().app, "/compile", Some("application/json"), text).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        reply.text(),
        concat!(
            r#"{"data":{"t":{"tag":"red"},"u":{"tag":"red","x":1},"z":1,"a":[0.1,1e+300,1,0,"#,
            r#"18446744073709552000,18446744073709552000,-9223372036854776000,5e-324,"é\n"]},"errors":[]}"#
        )
    );
}

/// `[0,0,…]`: each `0` is a whole `serde_json::Value` once read, dozens of times its text.
fn dense(elements: usize) -> String {
    let mut text = String::with_capacity(2 * elements + 64);
    text.push('[');
    for _ in 1..elements {
        text.push_str("0,");
    }
    text.push_str("0]");
    text
}

#[tokio::test]
async fn a_body_whose_json_would_take_too_much_memory_is_refused() {
    let server = server();
    // 4 MiB of text.
    let elements = 2 * 1024 * 1024;
    let gateway = GOOGLE.id_token(json!({}));
    let bodies = [
        ("/compile", format!(r#"{{"code":{},"data":{}}}"#, add_1_2(), dense(elements))),
        ("/interpret", format!(r#"{{"model":{},"input":{},"mode":"present"}}"#, add_1_2(), dense(elements))),
    ];
    for (path, body) in bodies {
        assert!(body.len() < 50 * 1024 * 1024);
        let reply = post_with(&server.app, path, Some("application/json"), body).await;
        assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE, "{path}");
        assert_eq!(
            reply.json(),
            json!({ "error": "the request is too large to read", "reason": "input-too-large", "category": "malformed" })
        );
    }
    // Preflight reads its body only for the gateway.
    let body = format!(r#"{{"stage":"s0","code":{},"config":{}}}"#, add_1_2(), dense(elements));
    let reply = send(
        &server.app,
        Request::post("/preflight")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.clone()))
            .unwrap(),
    )
    .await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    let request = Request::post("/preflight")
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-caller-identity", gateway)
        .body(Body::from(body))
        .unwrap();
    let reply = send(&server.app, request).await;
    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(reply.headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        reply.json()["error"],
        json!({ "code": 413, "message": "the request is too large to read", "reason": "input-too-large", "category": "malformed" })
    );
}

#[tokio::test]
async fn a_large_body_within_both_limits_is_read() {
    let server = server();
    // 40 MiB of text that takes about as much once read, and 256 Ki numbers (18 MiB read).
    let long = "x".repeat(40 * 1024 * 1024);
    let body = format!(r#"{{"code":{},"data":{{"s":"{long}","n":{}}}}}"#, add_1_2(), dense(256 * 1024));
    let reply = post_with(&server.app, "/compile", Some("application/json"), body).await;
    assert_eq!(reply.json(), json!({ "data": 3, "errors": [] }));
    // Past the wire limit, as before: a missing body.
    let body = format!(r#"{{"code":{},"data":"{}"}}"#, add_1_2(), "x".repeat(50 * 1024 * 1024));
    let reply = post_with(&server.app, "/compile", Some("application/json"), body).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
}

/// A body that records whether anything asked for it.
struct Watched(Arc<std::sync::atomic::AtomicBool>);

impl http_body::Body for Watched {
    type Data = axum::body::Bytes;
    type Error = std::convert::Infallible;

    fn poll_frame(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        std::task::Poll::Ready(Some(Ok(http_body::Frame::data(r#"{"stage":"s0","code":{}}"#.into()))))
    }
}

#[tokio::test]
async fn preflight_takes_no_body_from_a_caller_that_isn_t_the_gateway() {
    let server = server();
    for caller in [None, Some("not-a-token".to_owned()), Some(GoogleKey::generate().id_token(json!({})))] {
        let asked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut request = Request::post("/preflight").header(header::CONTENT_TYPE, "application/json");
        if let Some(token) = &caller {
            request = request.header("x-caller-identity", token);
        }
        let reply = send(&server.app, request.body(Body::new(Watched(asked.clone()))).unwrap()).await;
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "{caller:?}");
        assert!(!asked.load(std::sync::atomic::Ordering::SeqCst), "{caller:?}: its body was read");
    }
    // The gateway's is read.
    let asked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let request = Request::post("/preflight")
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-caller-identity", GOOGLE.id_token(json!({})))
        .body(Body::new(Watched(asked.clone())))
        .unwrap();
    let _ = send(&server.app, request).await;
    assert!(asked.load(std::sync::atomic::Ordering::SeqCst));
}

// What a request takes, measured by the allocator for this thread (each test runs on its own,
// and a handler runs on the test's thread).

thread_local! {
    static NOW: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
    static PEAK: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
}

struct Counting;

fn grew(bytes: usize) {
    let _ = NOW.try_with(|now| {
        now.set(now.get().wrapping_add(bytes as isize));
        let _ = PEAK.try_with(|peak| peak.set(peak.get().max(now.get())));
    });
}

fn shrank(bytes: usize) {
    let _ = NOW.try_with(|now| now.set(now.get().wrapping_sub(bytes as isize)));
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
        grew(size);
        shrank(layout.size());
        unsafe { std::alloc::System.realloc(at, layout, size) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// The most a request took at once while the server answered it.
async fn peak_of(app: &Router, request: Request<Body>) -> (Reply, usize) {
    let start = NOW.with(std::cell::Cell::get);
    PEAK.with(|peak| peak.set(start));
    let reply = send(app, request).await;
    (reply, PEAK.with(std::cell::Cell::get).wrapping_sub(start).max(0) as usize)
}

/// A program, `add 1 2..`, in a pool with `n` more nodes it never reaches.
fn pool(n: usize) -> Value {
    let mut pool = add_1_2();
    for i in 0..n {
        pool[(100 + i).to_string()] = json!({ "tag": "STR", "elts": ["some text"] });
    }
    pool
}

fn model_of(kind: graffiticode_l0000::ModelKind) -> Value {
    graffiticode_l0000::Model::new("0000", kind).to_json()
}

/// Each route, given as much as it admits within a small room, takes no more than that room. Its
/// body's bytes are made before the measure starts, and are not counted. The largest request
/// it admits is found by halving.
#[tokio::test]
async fn the_largest_request_a_route_admits_takes_no_more_than_its_room() {
    const ROOM: usize = 4 * 1024 * 1024;
    // The router, the evaluation of `add 1 2..` and its answer.
    const BESIDES: usize = 256 * 1024;
    let server = server_built(Compiler::new(L0000), HttpCaching::default(), false, ROOM);
    let gateway = GOOGLE.id_token(json!({}));
    type Make = Box<dyn Fn(usize) -> (&'static str, Value)>;
    let list = |n: usize| Value::Array(vec![json!(0); n]);
    let record = |n: usize| Value::Object((0..n).map(|i| (format!("k{i}"), json!({ "tag": "v" }))).collect());
    let recorded = |n: usize| {
        let completed: serde_json::Map<String, Value> =
            (0..n).map(|i| (format!("x:{i}"), json!({ "argd": "d", "result": { "a": [1] } }))).collect();
        json!({ "completed": completed, "blocked": [] })
    };
    let cases: Vec<(&str, Make)> = vec![
        ("long data", Box::new(|n| ("/compile", json!({ "code": add_1_2(), "data": "x".repeat(n) })))),
        ("dense data", Box::new(move |n| ("/compile", json!({ "code": add_1_2(), "data": list(n) })))),
        ("wide data", Box::new(move |n| ("/compile", json!({ "code": add_1_2(), "data": record(n) })))),
        ("wide config", Box::new(move |n| ("/compile", json!({ "code": add_1_2(), "data": {}, "config": record(n) })))),
        ("large code", Box::new(|n| ("/compile", json!({ "code": pool(n), "data": {} })))),
        ("a model", Box::new(|n| ("/compile", json!({ "code": pool(n), "data": {}, "form": "model" })))),
        (
            "a planned stage",
            Box::new(|n| ("/compile", json!({ "code": pool(n), "data": {}, "stage": "s0", "admissionToken": "adm" }))),
        ),
        (
            "a value model",
            Box::new(move |n| {
                let model = model_of(graffiticode_l0000::ModelKind::Value(record(n)));
                ("/interpret", json!({ "model": model, "input": {} }))
            }),
        ),
        (
            "a plan model",
            Box::new(|n| {
                let model = model_of(graffiticode_l0000::ModelKind::Plan(pool(n)));
                ("/interpret", json!({ "model": model, "input": {} }))
            }),
        ),
        (
            "a large input",
            Box::new(move |n| {
                let model = model_of(graffiticode_l0000::ModelKind::Plan(data_program()));
                ("/interpret", json!({ "model": model, "input": record(n) }))
            }),
        ),
        (
            "recorded occurrences",
            Box::new(move |n| {
                let model = model_of(graffiticode_l0000::ModelKind::Plan(add_1_2()));
                let body = json!({ "model": model, "input": {}, "operation": "materialize", "recorded": recorded(n) });
                ("/interpret", body)
            }),
        ),
        (
            "long metadata",
            Box::new(|n| {
                let long = "x".repeat(n);
                let body = json!({
                    "code": add_1_2(), "data": {}, "connectionId": long, "invocationToken": long,
                    "stage": long, "admissionToken": long,
                });
                ("/compile", body)
            }),
        ),
        (
            "a long command session",
            Box::new(|n| {
                let model = model_of(graffiticode_l0000::ModelKind::Plan(add_1_2()));
                let body =
                    json!({ "model": model, "input": {}, "operation": "start", "commandSession": "x".repeat(n) });
                ("/interpret", body)
            }),
        ),
        (
            "preflight lang",
            Box::new(|n| ("/preflight", json!({ "stage": "s0", "code": add_1_2(), "lang": "0".repeat(n) }))),
        ),
        ("preflight code", Box::new(|n| ("/preflight", json!({ "stage": "s0", "code": pool(n) })))),
        (
            "preflight config",
            Box::new(move |n| ("/preflight", json!({ "stage": "s0", "code": add_1_2(), "config": record(n) }))),
        ),
    ];
    for (case, make) in cases {
        let request = |n: usize| {
            let (path, body) = make(n);
            let body = body.to_string();
            let request = Request::post(path)
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-caller-identity", &gateway)
                .body(Body::from(body.clone()))
                .unwrap();
            (request, body.len())
        };
        let admitted = |n: usize| {
            let (request, _) = request(n);
            let app = server.app.clone();
            async move { send(&app, request).await.status != StatusCode::PAYLOAD_TOO_LARGE }
        };
        let (mut low, mut high) = (1, 2);
        assert!(admitted(low).await, "{case}");
        while admitted(high).await {
            (low, high) = (high, high * 2);
        }
        while high - low > 1 {
            let mid = low + (high - low) / 2;
            if admitted(mid).await { low = mid } else { high = mid }
        }
        let (request, wire) = request(low);
        let (reply, peak) = peak_of(&server.app, request).await;
        assert_ne!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
        eprintln!("{case}: {low} admitted, {wire} bytes, took {peak}");
        assert!(peak <= ROOM + BESIDES, "{case}: {low} admitted ({wire} bytes), took {peak}");
    }
}

// Sweep G, phase 1: the form page sends no Referer, and reports CSP only where its URL holds no
// credential.
#[tokio::test]
async fn the_form_page_sends_no_referrer_and_reports_csp_only_without_a_credential() {
    let server = server();
    let public = get(&server.app, "/form?id=abc&origin=https%3A%2F%2Fconsole.graffiticode.org").await;
    assert_eq!(public.status, StatusCode::OK);
    assert_eq!(public.headers[header::REFERRER_POLICY], "no-referrer");
    let policy = public.headers["content-security-policy-report-only"].to_str().unwrap();
    assert!(
        policy.contains("report-uri /csp-report") && policy.contains("connect-src 'self' https://*.graffiticode.org")
    );
    assert!(public.headers.get("content-security-policy").is_none(), "report-only, never enforced");

    for uri in [
        "/form?id=abc&access_token=bad-token",
        "/form?id=abc&url=https%3A%2F%2Fapi.graffiticode.org%2Fdata%3Fid%3Dabc%26access_token%3Dt",
        "/form?id=abc&token=t",
    ] {
        let form = get(&server.app, uri).await;
        assert_eq!(form.status, StatusCode::OK, "{uri}");
        assert_eq!(form.headers[header::REFERRER_POLICY], "no-referrer", "{uri}");
        assert!(form.headers.get("content-security-policy-report-only").is_none(), "{uri}");
    }
    // Only the form page.
    let schema = get(&server.app, "/schema.json").await;
    assert!(schema.headers.get(header::REFERRER_POLICY).is_none());
    assert!(schema.headers.get("content-security-policy-report-only").is_none());
}

#[tokio::test]
async fn a_csp_report_is_taken_within_its_limit() {
    let server = server();
    let report = |body: String| {
        Request::post("/csp-report")
            .header(header::CONTENT_TYPE, "application/csp-report")
            .body(Body::from(body))
            .unwrap()
    };
    let taken = send(
        &server.app,
        report(json!({ "csp-report": { "violated-directive": "img-src", "blocked-uri": "inline" } }).to_string()),
    )
    .await;
    assert_eq!(taken.status, StatusCode::NO_CONTENT);
    assert_eq!(taken.headers[header::CACHE_CONTROL], "no-store");
    // Not JSON, or not a report: still 204, nothing to say.
    assert_eq!(send(&server.app, report("not json".to_owned())).await.status, StatusCode::NO_CONTENT);
    let large = send(&server.app, report("x".repeat(form_page_limit() + 1))).await;
    assert_eq!(large.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(get(&server.app, "/csp-report").await.status, StatusCode::METHOD_NOT_ALLOWED);
}

fn form_page_limit() -> usize {
    l0000r_server::form_page::REPORT_LIMIT
}

// Instance state (docs/form-state-and-instances.md §3.4-§3.5): `/interpret`'s `apply`, and a
// read that presents a state.

/// A dialect that declares changes: its apply shows what it was given, refusing any change but
/// `set-cell`; its interpretation shows the instance state it was offered.
struct Folding;

#[async_trait]
impl graffiticode_l0000::Dialect for Folding {
    fn lang_id(&self) -> &str {
        "0000"
    }
    async fn interpret(
        &self,
        _model: &graffiticode_l0000::Model,
        input: &Value,
        state: Option<&Value>,
        _mode: graffiticode_l0000::Mode,
    ) -> Option<Result<Value, Vec<graffiticode_l0000::Diagnostic>>> {
        Some(Ok(json!({ "input": input, "state": state })))
    }
    async fn apply(
        &self,
        _model: &graffiticode_l0000::Model,
        baseline: &Value,
        state: Option<&Value>,
        changes: &[Value],
        derived: Option<&Value>,
    ) -> Option<Result<Value, Vec<graffiticode_l0000::Diagnostic>>> {
        if changes.iter().any(|change| change["type"] != "set-cell") {
            return Some(Err(vec![
                graffiticode_l0000::Diagnostic::new("Error: not a change").with_code("change-refused"),
            ]));
        }
        Some(Ok(json!({ "v": 1, "baseline": baseline, "prior": state, "changes": changes, "derived": derived })))
    }
}

async fn folding_model(server: &Server) -> Value {
    compile(&server.app, json!({ "code": add_1_2(), "data": {}, "form": "model" })).await.json()["model"].clone()
}

/// Exactly what the API's `comp.js` sends for an apply.
fn comp_js_apply(model: &Value, state: Value, changes: Value, derived: Value) -> Value {
    json!({ "model": model, "state": state, "changes": changes, "derived": derived, "operation": "apply", "auth": null, "options": {} })
}

#[tokio::test]
async fn an_apply_folds_changes_against_the_program_s_baseline() {
    let server = server_for(Compiler::new(Folding));
    let model = folding_model(&server).await;
    let change = json!({ "type": "set-cell", "sheet": "s1", "cell": "A1", "text": "10" });
    let derived = json!({ "sheets": { "s1": { "A1": { "formattedValue": "10" } } } });
    let reply = interpret(&server.app, comp_js_apply(&model, Value::Null, json!([change]), derived.clone())).await;
    assert_eq!(reply.status, StatusCode::OK);
    let body = reply.json();
    assert_eq!(body["errors"], json!([]));
    // The baseline is the program's result with no input and no state (1 + 2).
    assert_eq!(body["data"], json!({ "v": 1, "baseline": 3, "prior": null, "changes": [change], "derived": derived }));
    assert_eq!(body["revision"], json!(REVISION));
    // A second save folds onto the first.
    let prior = body["data"].clone();
    let reply = interpret(&server.app, comp_js_apply(&model, prior.clone(), json!([change]), Value::Null)).await;
    assert_eq!(reply.json()["data"]["prior"], prior);
}

#[tokio::test]
async fn an_apply_the_dialect_refuses_answers_its_refusal() {
    let server = server_for(Compiler::new(Folding));
    let model = folding_model(&server).await;
    let reply =
        interpret(&server.app, comp_js_apply(&model, Value::Null, json!([{ "type": "drop-table" }]), Value::Null))
            .await;
    let body = reply.json();
    assert_eq!(body["errors"][0]["code"], json!("change-refused"), "{body}");
}

#[tokio::test]
async fn a_language_that_declares_no_changes_can_t_apply() {
    let server = server();
    let model =
        compile(&server.app, json!({ "code": add_1_2(), "data": {}, "form": "model" })).await.json()["model"].clone();
    let reply =
        interpret(&server.app, comp_js_apply(&model, Value::Null, json!([{ "type": "set-cell" }]), Value::Null)).await;
    let body = reply.json();
    assert_eq!(body["errors"][0]["code"], json!("changes-not-understood"), "{body}");
}

#[tokio::test]
async fn an_apply_s_request_is_checked_before_anything_runs() {
    let server = server_for(Compiler::new(Folding));
    let model = folding_model(&server).await;
    let change = json!([{ "type": "set-cell" }]);
    let bad = |mutate: &dyn Fn(&mut Value)| {
        let mut body = comp_js_apply(&model, Value::Null, change.clone(), Value::Null);
        mutate(&mut body);
        body
    };
    for (label, body) in [
        ("input", bad(&|b| b["input"] = json!({}))),
        ("no changes", bad(&|b| b["changes"] = json!([]))),
        ("changes not an array", bad(&|b| b["changes"] = json!({}))),
        (
            "no state key",
            bad(&|b| {
                b.as_object_mut().unwrap().remove("state");
            }),
        ),
        (
            "no derived key",
            bad(&|b| {
                b.as_object_mut().unwrap().remove("derived");
            }),
        ),
        ("state not an object", bad(&|b| b["state"] = json!("s"))),
        ("recorded", bad(&|b| b["recorded"] = json!({ "completed": {} }))),
        ("commandSession", bad(&|b| b["commandSession"] = json!("cs"))),
        (
            "no model",
            bad(&|b| {
                b.as_object_mut().unwrap().remove("model");
            }),
        ),
    ] {
        assert_eq!(interpret(&server.app, body).await.status, StatusCode::BAD_REQUEST, "{label}");
    }
}

#[tokio::test]
async fn an_oversized_apply_is_refused() {
    let server = server_for(Compiler::new(Folding));
    let model = folding_model(&server).await;
    let big = "x".repeat(600 * 1024);
    for body in [
        comp_js_apply(&model, json!({ "v": 1, "big": big }), json!([{ "type": "set-cell" }]), Value::Null),
        comp_js_apply(
            &model,
            Value::Null,
            json!([{ "type": "set-cell", "text": "x".repeat(300 * 1024) }]),
            Value::Null,
        ),
        comp_js_apply(&model, Value::Null, Value::Array(vec![json!({ "type": "set-cell" }); 5_001]), Value::Null),
    ] {
        assert_eq!(interpret(&server.app, body).await.status, StatusCode::PAYLOAD_TOO_LARGE);
    }
}

#[tokio::test]
async fn a_read_still_needs_its_input_and_may_present_a_state() {
    let server = server_for(Compiler::new(Folding));
    let model = folding_model(&server).await;
    let reply = interpret(&server.app, json!({ "model": model, "mode": "present" })).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST, "get without input");
    let state = json!({ "v": 1, "sheets": {} });
    let reply = interpret(&server.app, json!({ "model": model, "input": {}, "state": state, "mode": "present" })).await;
    assert_eq!(reply.json()["data"], json!({ "input": {}, "state": state }));
    // Only a read or an apply takes a state, and only an apply takes changes.
    for body in [
        json!({ "model": model, "input": {}, "state": "s" }),
        json!({ "model": model, "input": {}, "changes": [] }),
        json!({ "model": model, "input": {}, "derived": {} }),
        json!({ "model": model, "input": {}, "state": state, "operation": "materialize", "recorded": { "completed": {} } }),
    ] {
        assert_eq!(interpret(&server.app, body).await.status, StatusCode::BAD_REQUEST);
    }
}
