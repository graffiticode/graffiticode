// SPDX-License-Identifier: MIT

//! The readiness protocol: a command's capture of a real L0187 board, under a render grant,
//! through L0187's own /form View bundle (`tools/build-capture-test-views.mjs`), with the API's
//! `/data` held well past several probe intervals, as production's was for a fresh item.
//!
//! In production (C-1, i4-l0013r, 2026-12-15) the camera took the View's "Loading…" placeholder
//! for content: it was ink and it held still, so the camera decided its crop around it, then
//! re-captured that 76×30 rectangle after the board had painted. The PNG was a strip of the
//! board's border and three grid dots. A View with the protocol says `loading` before it
//! paints and `ready` once its Form has committed, so the crop is decided on the board.
//!
//! Needs Chrome and a built View: `L0187_VIEW_DIR` (the fixed build). With
//! `L0187_RELEASED_VIEW_DIR` too, the released View (l0000-view 0.6.2, which C-1 ran) is run as
//! the control: it must still produce the strip, or this test proves nothing. Skipped, loudly,
//! without them. The View sends its API calls to `http://localhost:3100` when served from
//! localhost, so the stand-in API listens there, and the tests here take turns with it. With
//! `L0187_CAPTURE_OUT` set to a directory, each photograph is also written there.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json as Body, Router};
use graffiticode_l0013::{Camera, RenderGrant, SnapRequest};
use l0013_capture::{CameraError, ChromeCamera, Config, Storage, pixels};
use serde_json::{Value, json};

const API_PORT: u16 = 3100;
/// C-1's L0187 fixture task, and the item it was saved as.
const TASK: &str = "eyJ0YXNrSWRzIjpbIlk1UEw4R212dk1kdHZ3NzlWbkJ1Il19";
const ITEM: &str = "CXLUhRUAflsV9bKeGsDZ";
const GRANT: &str = "grant-l0187";
const GRANT_HEADER: &str = "graffiticode-render-grant";
/// C-1's board (three green stickies: alpha, beta, gamma) as L0187's compiler answers it,
/// wrapped as the API's GET /data answers it.
const DATA: &str = include_str!("fixtures/l0187-board.data.json");
/// One API test at a time: they share port 3100.
static PORT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Production's fresh read held "Loading…" for about a second; this is twelve probe intervals.
const HELD: Duration = Duration::from_secs(3);
const IMMEDIATE: Duration = Duration::ZERO;

#[derive(Default)]
struct Seen {
    /// (path, grant header) of every API request.
    requests: Mutex<Vec<(String, Option<String>)>>,
}

fn cors(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("*"));
    headers.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST, OPTIONS"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Percent-encodes a query value as `URLSearchParams` does.
fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => (b as char).to_string(),
            b' ' => "+".to_owned(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn grant_of(headers: &HeaderMap) -> Option<String> {
    headers.get(GRANT_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned)
}

type ApiState = (Arc<Seen>, String, String, Duration);

/// The API, as production answers a capture under a render grant: /form redirects to the
/// language's View with the data URL; /data answers the board after `hold`, and only to the
/// grant (a private item); anything posted is refused.
async fn serve_api(view_origin: String, seen: Arc<Seen>, hold: Duration) -> tokio::task::JoinHandle<()> {
    let data_url = format!("http://localhost:{API_PORT}/data?id={TASK}&generations=%40L0187%3Dinterp-1");
    let app = Router::new()
        .route(
            "/form",
            get(|State((seen, view, data, _)): State<ApiState>, headers: HeaderMap| async move {
                seen.requests.lock().unwrap().push(("/form".into(), grant_of(&headers)));
                let location = format!("{view}/form?id={TASK}&url={}", encode(&data));
                let mut response = StatusCode::FOUND.into_response();
                response.headers_mut().insert(header::LOCATION, HeaderValue::from_str(&location).unwrap());
                response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                response
            }),
        )
        .route(
            "/data",
            get(|State((seen, _, _, hold)): State<ApiState>, headers: HeaderMap| async move {
                let grant = grant_of(&headers);
                seen.requests.lock().unwrap().push(("/data".into(), grant.clone()));
                if grant.as_deref() != Some(GRANT) {
                    let refused = json!({ "status": "error", "error": { "code": 404, "message": "" } });
                    return cors((StatusCode::NOT_FOUND, Body(refused)).into_response());
                }
                tokio::time::sleep(hold).await;
                cors(Body(serde_json::from_str::<Value>(DATA).unwrap()).into_response())
            })
            .options(|| async { cors(StatusCode::NO_CONTENT.into_response()) }),
        )
        .route(
            "/compile",
            axum::routing::post(|State((seen, ..)): State<ApiState>, headers: HeaderMap| async move {
                seen.requests.lock().unwrap().push(("/compile".into(), grant_of(&headers)));
                cors((StatusCode::NOT_FOUND, Body(json!({ "status": "error" }))).into_response())
            })
            .options(|| async { cors(StatusCode::NO_CONTENT.into_response()) }),
        )
        .route(
            "/api/form/resolve",
            get(|Query(query): Query<HashMap<String, String>>, headers: HeaderMap| async move {
                assert_eq!(query.get("id").map(String::as_str), Some(ITEM));
                assert_eq!(grant_of(&headers).as_deref(), Some(GRANT));
                Body(json!({ "taskId": TASK, "lang": "0187" }))
            }),
        )
        .with_state((seen, view_origin, data_url, hold));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", API_PORT))
        .await
        .unwrap_or_else(|e| panic!("the stand-in API needs 127.0.0.1:{API_PORT} (the View's localhost API): {e}"));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() })
}

/// L0187's View bundle: /form is its index.html.
async fn serve_view(dir: PathBuf) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/form",
            get(|State(dir): State<PathBuf>| async move {
                let html = std::fs::read_to_string(dir.join("index.html")).unwrap();
                ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html)
            }),
        )
        .route(
            "/assets/{file}",
            get(|State(dir): State<PathBuf>, Path(file): Path<String>| async move {
                let bytes = std::fs::read(dir.join("assets").join(&file)).unwrap();
                let kind = if file.ends_with(".js") { "text/javascript" } else { "text/css" };
                ([(header::CONTENT_TYPE, kind)], bytes)
            }),
        )
        .with_state(dir);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://localhost:{}", listener.local_addr().unwrap().port());
    (origin, tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }))
}

struct Discard;

#[async_trait::async_trait]
impl Storage for Discard {
    async fn put_png(&self, _: &str, _: &[u8]) -> Result<String, CameraError> {
        unreachable!("a command's capture stores nothing")
    }
}

/// One command capture of the board under a render grant, `/data` held for `hold`.
async fn capture(
    view_dir: &std::path::Path,
    hold: Duration,
    width: Option<f64>,
) -> (Result<Vec<u8>, CameraError>, Vec<(String, Option<String>)>) {
    let seen = Arc::new(Seen::default());
    let (view_origin, view) = serve_view(view_dir.to_path_buf()).await;
    let api = serve_api(view_origin, seen.clone(), hold).await;
    let api_url = format!("http://localhost:{API_PORT}");
    let config = Config {
        api_url: api_url.clone(),
        app_url: api_url,
        chrome: None,
        fallback_token: None,
        timeouts: Default::default(),
    };
    let camera = ChromeCamera::new(config, reqwest::Client::new(), Discard);
    let request = SnapRequest {
        item: ITEM.to_owned(),
        render_grant: Some(RenderGrant::new(GRANT.into(), 1)),
        width,
        ..SnapRequest::default()
    };
    let png = camera.render(request).await;
    api.abort();
    view.abort();
    let _ = api.await;
    let requests = seen.requests.lock().unwrap().clone();
    (png, requests)
}

/// The stickies' green (Tailwind green-500, #22c55e).
fn green(p: &image::Rgba<u8>) -> bool {
    p[1] > 150 && p[0] < 110 && p[2] < 140 && p[1] as i32 - p[0] as i32 > 80
}

/// What the photograph shows: its size, the share of green, and how many separate green
/// blocks its greenest row crosses.
fn looks(png: &[u8]) -> ((u32, u32), f64, usize) {
    let image = pixels::decode(png).unwrap().to_rgba8();
    let (w, h) = image.dimensions();
    let share = image.pixels().filter(|p| green(p)).count() as f64 / f64::from(w * h);
    // The greenest row (below the stickies' text, through all three if they are there), and the
    // separate green blocks it crosses.
    let row = (0..h).max_by_key(|&y| (0..w).filter(|&x| green(image.get_pixel(x, y))).count()).unwrap_or(0);
    let (mut blocks, mut length) = (0, 0);
    for x in 0..w {
        if green(image.get_pixel(x, row)) {
            length += 1;
            if length == 8 {
                blocks += 1;
            }
        } else {
            length = 0;
        }
    }
    ((w, h), share, blocks)
}

fn view_dir(var: &str) -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var(var).ok()?);
    dir.join("index.html").exists().then_some(dir)
}

fn ready() -> Option<PathBuf> {
    if chromiumoxide::detection::default_executable(Default::default()).is_err() {
        eprintln!("SKIPPED: no Chrome found on this machine; the L0187 capture was not exercised");
        return None;
    }
    let dir = view_dir("L0187_VIEW_DIR");
    if dir.is_none() {
        eprintln!("SKIPPED: set L0187_VIEW_DIR to a built L0187 View (tools/build-capture-test-views.mjs)");
    }
    dir
}

/// Keeps a photograph in `L0187_CAPTURE_OUT`, when set, for a person to look at.
fn keep(name: &str, png: &[u8]) {
    if let Ok(dir) = std::env::var("L0187_CAPTURE_OUT") {
        std::fs::write(PathBuf::from(dir).join(format!("{name}.png")), png).unwrap();
    }
}

fn only_reads(requests: &[(String, Option<String>)]) {
    let paths: Vec<&str> = requests.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(paths, ["/form", "/data"], "{requests:?}");
    assert!(requests.iter().all(|(_, g)| g.as_deref() == Some(GRANT)), "{requests:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_capture_waits_past_a_held_loading_placeholder_and_photographs_all_three_stickies() {
    let Some(dir) = ready() else { return };
    let _port = PORT.lock().await;
    for (label, hold) in [("held", HELD), ("immediate", IMMEDIATE)] {
        let (png, requests) = capture(&dir, hold, None).await;
        let png = png.unwrap_or_else(|e| panic!("{label}: {e}"));
        keep(&format!("fixed-{label}"), &png);
        only_reads(&requests);
        let (size, share, blocks) = looks(&png);
        eprintln!("{label}: {size:?}, {share:.3} green, {blocks} sticky blocks");
        assert_eq!(blocks, 3, "{label}: the photograph doesn't show three stickies");
        assert!(share > 0.25, "{label}: too little of the photograph is sticky ({share:.3})");
        // The whole board, title to bottom edge: wider than tall, at the default width.
        assert_eq!(size.0, 1024, "{label}");
        assert!(size.1 > 250 && size.1 < 600, "{label}: {size:?}");
    }
}

/// An output larger than the crop: the camera re-renders the page at a higher device scale and
/// re-captures only the crop. The View must still be ready there, and the stickies' edges sharp.
#[tokio::test(flavor = "multi_thread")]
async fn the_higher_scale_recapture_holds_the_view_to_its_signal_and_stays_sharp() {
    let Some(dir) = ready() else { return };
    let _port = PORT.lock().await;
    let (png, requests) = capture(&dir, HELD, Some(4096.0)).await;
    let png = png.unwrap();
    keep("fixed-held-4096", &png);
    only_reads(&requests);
    let (size, share, blocks) = looks(&png);
    eprintln!("4096 wide: {size:?}, {share:.3} green, {blocks} sticky blocks");
    assert_eq!(size.0, 4096);
    assert_eq!(blocks, 3);
    // Re-rendered, not enlarged: across a sticky's left edge, green to background is a step
    // of at most a few pixels at 4096 wide (an enlarged 2× capture blurs it over ~4).
    let image = pixels::decode(&png).unwrap().to_rgba8();
    let row = (0..size.1).max_by_key(|&y| (0..size.0).filter(|&x| green(image.get_pixel(x, y))).count()).unwrap();
    let first = (0..size.0).find(|&x| green(image.get_pixel(x, row))).unwrap();
    let ramp = (first.saturating_sub(12)..first)
        .filter(|&x| {
            let p = image.get_pixel(x, row);
            p[1] as i32 - p[0] as i32 > 20 // tinted toward green: part of the edge's blur
        })
        .count();
    assert!(ramp <= 4, "a soft edge ({ramp} px) means the crop was enlarged, not re-rendered");
}

/// The control: the released View (l0000-view 0.6.2, which C-1 ran) never signals, so the
/// camera falls back to pixels and photographs the placeholder's rectangle, as production did.
/// If this ever passes for three stickies, the test above can't tell the fix apart.
#[tokio::test(flavor = "multi_thread")]
async fn the_released_view_still_produces_the_strip_production_photographed() {
    if ready().is_none() {
        return;
    }
    let Some(dir) = view_dir("L0187_RELEASED_VIEW_DIR") else {
        eprintln!("SKIPPED: set L0187_RELEASED_VIEW_DIR to run the released View as the control");
        return;
    };
    let _port = PORT.lock().await;
    let (png, requests) = capture(&dir, HELD, None).await;
    let png = png.unwrap();
    keep("released-held", &png);
    only_reads(&requests);
    let (size, share, blocks) = looks(&png);
    eprintln!("released, held: {size:?}, {share:.3} green, {blocks} sticky blocks");
    assert_eq!(blocks, 0, "the released View's capture shows stickies: the control no longer reproduces C-1");
    assert!(share < 0.01, "{share:.3}");
    // A strip: the placeholder's rectangle is far wider than tall.
    assert!(f64::from(size.0) / f64::from(size.1) > 2.0, "{size:?}");
}
