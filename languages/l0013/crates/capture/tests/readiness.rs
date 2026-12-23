// SPDX-License-Identifier: MIT

//! The readiness protocol against a real headless Chrome and hand-written forms: what a View
//! that takes part says (`loading`, `ready`, `failed`; `browser::CAPTURE_CONTEXT_SCRIPT`) and
//! what an older View that says nothing gets. The real L0187 View is in `l0187.rs`.
//!
//! The Chrome tests are skipped, loudly, where no Chrome is installed.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use axum::extract::Query;
use axum::http::header;
use axum::response::Html;
use axum::routing::get;
use axum::{Json as Body, Router};
use graffiticode_l0013::{Camera, RenderGrant, SnapRequest};
use l0013_capture::{CameraError, ChromeCamera, Config, Storage, Timeouts, pixels};
use serde_json::json;

/// The placeholder, as the shared View draws it: centred near the top, for `HOLD_MS`. Ink that
/// holds still for far longer than the camera's probes.
const HOLD_MS: u64 = 2_000;

/// How long an older View's placeholder holds. The camera judges such a View by its pixels and
/// photographs whatever first holds still, so the placeholder must outlast that judgement: two
/// full-page samples after the page has loaded, which under parallel load (each test launches its
/// own Chrome) took longer than `HOLD_MS` and photographed the content instead. The camera
/// returns as soon as it has decided, so a long hold costs the test nothing.
const LEGACY_HOLD_MS: u64 = 20_000;

/// Shows "Loading…", and after `hold` ms replaces it with `content`. With `signals`, it takes
/// part in the protocol: `loading` before anything paints, `ready` after the content commits.
fn page(content: &str, signals: bool, hold: u64) -> String {
    let (loading, ready) = if signals {
        (
            "window.__graffiticodeCapture.signal('loading');",
            "requestAnimationFrame(() => window.__graffiticodeCapture.signal('ready'));",
        )
    } else {
        ("", "")
    };
    format!(
        r#"<!doctype html><html><head><script>{loading}</script></head>
<body style="margin:0;background:#fff;font:16px sans-serif">
<div id="root"><div style="text-align:center;padding-top:24px">Loading…</div></div>
<script>setTimeout(() => {{ document.getElementById('root').innerHTML = `{content}`; {ready} }}, {hold});</script>
</body></html>"#
    )
}

/// A lone digit, far from where the placeholder was: small, but real content.
const DIGIT: &str =
    r#"<div style="position:absolute;left:600px;top:400px;font:bold 20px sans-serif;color:#000">7</div>"#;

fn form(task: &str) -> String {
    match task {
        // A View taking part, whose content is a lone digit.
        "digit" => page(DIGIT, true, HOLD_MS),
        // The same form from an older View: it says nothing, and holds its placeholder past the
        // camera's judgement (`LEGACY_HOLD_MS`).
        "digit-legacy" => page(DIGIT, false, LEGACY_HOLD_MS),
        // Loading, then failed: it can't render.
        "fails" => r#"<!doctype html><html><head><script>window.__graffiticodeCapture.signal('loading');</script></head>
<body><div>Loading…</div><script>setTimeout(() => window.__graffiticodeCapture.signal('failed', 'no such task'), 500);</script></body></html>"#
            .to_owned(),
        // Says loading, and never anything else.
        "never" => r#"<!doctype html><html><head><script>window.__graffiticodeCapture.signal('loading');</script></head>
<body><div>Loading…</div></body></html>"#
            .to_owned(),
        // A slow start: the View's script arrives late, after the page has finished loading,
        // and the page is blank until then. Waited for, never judged an older View.
        "late" => r#"<!doctype html><html><body style="margin:0;background:#fff;font:16px sans-serif">
<div id="root"></div>
<script>addEventListener('load', () => import('/late.js'));</script></body></html>"#
            .to_owned(),
        // The same, with static ink in the HTML (a heading) shown at once: it declares in the
        // HTML, so the heading alone is not taken for an older View's content.
        "late-declared" => r#"<!doctype html><html><head><meta name="graffiticode-capture" content="readiness-1"></head>
<body style="margin:0;background:#fff;font:16px sans-serif"><h1 style="margin:8px">Board</h1><div id="root"></div>
<script>addEventListener('load', () => import('/late.js'));</script></body></html>"#
            .to_owned(),
        // Ready, but never still (a box that keeps resizing), then back to loading for good.
        "relapse" => restless("setTimeout(() => window.__graffiticodeCapture.signal('loading'), 1500);"),
        // Ready, and never still.
        "restless" => restless(""),
        // Small, still and ready at the first scale; once enlarged, it never stops changing.
        "rescaled-restless" => rescaled(
            "const box = document.getElementById('box'); let n = 0;
             setInterval(() => { box.style.width = (10 + (n++ % 30)) + 'px'; }, 40);",
        ),
        // Small, still and ready at the first scale; once enlarged, it goes back to loading,
        // moves, and is ready again: not the content its crop was measured on.
        "rescaled-reready" => rescaled(
            "const c = window.__graffiticodeCapture; c.signal('loading');
             document.getElementById('box').style.left = '300px';
             setTimeout(() => requestAnimationFrame(() => c.signal('ready')), 200);",
        ),
        // Its page never finishes loading (an image that hangs past the deadline), and the View
        // never says more than loading.
        "hang-loading" => r#"<!doctype html><html><head><script>window.__graffiticodeCapture.signal('loading');</script></head>
<body style="margin:0;background:#fff;font:16px sans-serif"><div style="text-align:center;padding-top:24px">Loading…</div>
<img src="/hang" width="1" height="1"></body></html>"#
            .to_owned(),
        // The same unfinished page, with a View that is ready and still: photographed.
        "hang-ready" => format!(
            r#"<!doctype html><html><head><script>window.__graffiticodeCapture.signal('loading');</script></head>
<body style="margin:0;background:#fff">{BLUE}<img src="/hang" width="1" height="1">
<script>requestAnimationFrame(() => window.__graffiticodeCapture.signal('ready'));</script></body></html>"#
        ),
        other => panic!("no form {other}"),
    }
}

/// A blue block, large enough to dominate its crop.
const BLUE: &str =
    r#"<div style="position:absolute;left:100px;top:300px;width:300px;height:150px;background:#00f"></div>"#;

/// Ready at once with a box that keeps resizing, so it is never still; then `then`.
fn restless(then: &str) -> String {
    format!(
        r#"<!doctype html><html><head><script>window.__graffiticodeCapture.signal('loading');</script></head>
<body style="margin:0;background:#fff"><div id="box" style="position:absolute;left:100px;top:300px;height:150px;width:100px;background:#00f"></div>
<script>const box = document.getElementById('box'); let n = 0;
setInterval(() => {{ box.style.width = (100 + (n++ % 50) * 4) + 'px'; }}, 100);
requestAnimationFrame(() => window.__graffiticodeCapture.signal('ready'));
{then}</script></body></html>"#
    )
}

/// A small box, ready and still at the first device scale; `enlarged` runs once the camera
/// raises the scale for its second pass.
fn rescaled(enlarged: &str) -> String {
    format!(
        r#"<!doctype html><html><head><script>window.__graffiticodeCapture.signal('loading');</script></head>
<body style="margin:0;background:#fff"><div id="box" style="position:absolute;left:600px;top:400px;width:40px;height:20px;background:#000"></div>
<script>requestAnimationFrame(() => window.__graffiticodeCapture.signal('ready'));
const watch = setInterval(() => {{ if (devicePixelRatio > 2) {{ clearInterval(watch); {enlarged} }} }}, 20);</script></body></html>"#
    )
}

/// The late script of the "late" forms: declares, holds its own placeholder, then draws.
const LATE_JS: &str = r#"window.__graffiticodeCapture.signal('loading');
document.getElementById('root').textContent = 'Loading…';
setTimeout(() => {
  document.getElementById('root').innerHTML = '<div style="position:absolute;left:100px;top:300px;width:300px;height:150px;background:#00f"></div>';
  requestAnimationFrame(() => window.__graffiticodeCapture.signal('ready'));
}, 1000);"#;
/// Longer than several probe intervals, and than any "no declaration yet" grace a camera might allow.
const LATE_DELAY: Duration = Duration::from_millis(2_500);

/// Longer than any shortened render timeout below.
const HANG: Duration = Duration::from_secs(15);

/// Timeouts short enough that the deadline cases take seconds, not the production 30.
const SHORT: Timeouts = Timeouts { render: Duration::from_secs(4), recapture: Duration::from_secs(2) };

async fn serve() -> String {
    let app = Router::new()
        .route(
            "/form",
            get(|Query(query): Query<HashMap<String, String>>| async move {
                Html(form(query.get("id").map(String::as_str).unwrap_or_default()))
            }),
        )
        .route(
            "/late.js",
            get(|| async {
                tokio::time::sleep(LATE_DELAY).await;
                ([(header::CONTENT_TYPE, "text/javascript")], LATE_JS)
            }),
        )
        .route(
            "/hang",
            get(|| async {
                tokio::time::sleep(HANG).await;
                ([(header::CONTENT_TYPE, "image/gif")], Vec::<u8>::new())
            }),
        )
        .route(
            "/api/form/resolve",
            get(|Query(query): Query<HashMap<String, String>>| async move {
                let item = query.get("id").cloned().unwrap_or_default();
                Body(json!({ "taskId": item.trim_start_matches("item-") }))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

struct Discard;

#[async_trait::async_trait]
impl Storage for Discard {
    async fn put_png(&self, _: &str, _: &[u8]) -> Result<String, CameraError> {
        unreachable!("a command's capture stores nothing")
    }
}

/// A command's capture of `form`, under the production timeouts.
async fn render(form: &str) -> Result<Vec<u8>, CameraError> {
    render_within(form, Timeouts::default()).await
}

/// A command's capture of `form`.
async fn render_within(form: &str, timeouts: Timeouts) -> Result<Vec<u8>, CameraError> {
    let url = serve().await;
    let config = Config { api_url: url.clone(), app_url: url, chrome: None, fallback_token: None, timeouts };
    let camera = ChromeCamera::new(config, reqwest::Client::new(), Discard);
    let request = SnapRequest {
        item: format!("item-{form}"),
        render_grant: Some(RenderGrant::new("grant".into(), 1)),
        ..SnapRequest::default()
    };
    camera.render(request).await
}

fn chrome_is_installed() -> bool {
    let found = chromiumoxide::detection::default_executable(Default::default()).is_ok();
    if !found {
        eprintln!("SKIPPED: no Chrome found on this machine; the readiness protocol was not exercised");
    }
    found
}

/// Width : height of a photograph, and the share of its pixels that are dark or blue.
fn shape(png: &[u8]) -> (f64, f64, f64) {
    let image = pixels::decode(png).unwrap().to_rgba8();
    let total = f64::from(image.width() * image.height());
    let dark = image.pixels().filter(|p| p[0] < 100 && p[1] < 100 && p[2] < 100).count() as f64 / total;
    let blue = image.pixels().filter(|p| p[2] > 200 && p[0] < 60 && p[1] < 60).count() as f64 / total;
    (f64::from(image.width()) / f64::from(image.height()), dark, blue)
}

#[tokio::test(flavor = "multi_thread")]
async fn small_legitimate_content_is_photographed_not_the_placeholder_before_it() {
    if !chrome_is_installed() {
        return;
    }
    let png = render("digit").await.unwrap();
    let (aspect, dark, _) = shape(&png);
    eprintln!("digit: aspect {aspect:.2}, {dark:.3} dark");
    // The crop is the digit plus its margin, roughly square, and the digit fills a good part of
    // it; "Loading…" would be a strip four times wider than tall.
    assert!(aspect < 1.5, "the crop is a strip ({aspect:.2}): it was decided on the placeholder");
    assert!(dark > 0.05, "{dark:.3}");
}

/// The control, and the compatibility it keeps: an older View that says nothing is judged by
/// its pixels as before, so its held placeholder is still what gets photographed.
#[tokio::test(flavor = "multi_thread")]
async fn an_older_view_is_judged_by_pixels_as_before() {
    if !chrome_is_installed() {
        return;
    }
    let png = render("digit-legacy").await.unwrap();
    let (aspect, ..) = shape(&png);
    eprintln!("digit, older View: aspect {aspect:.2}");
    assert!(aspect > 2.5, "the older View's held placeholder wasn't photographed ({aspect:.2})");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_view_that_fails_stops_the_capture_with_its_reason() {
    if !chrome_is_installed() {
        return;
    }
    let started = Instant::now();
    let error = render("fails").await.unwrap_err().to_string();
    assert_eq!(error, "the form could not render: no such task");
    // Stopped by the signal, not the render deadline (30 s); with room for Chrome's launch under
    // parallel load.
    assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_view_that_never_becomes_ready_stops_the_capture_at_the_deadline() {
    if !chrome_is_installed() {
        return;
    }
    let error = render("never").await.unwrap_err().to_string();
    assert_eq!(error, "the form said it was loading and was not ready in time");
}

/// The View's script arrives 2.5 s after the page has finished loading. A blank page is
/// waited for, so the form's own content is photographed, not its placeholder.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_start_is_not_taken_for_an_older_view() {
    if !chrome_is_installed() {
        return;
    }
    let png = render("late").await.unwrap();
    let (aspect, _, blue) = shape(&png);
    eprintln!("late start: aspect {aspect:.2}, {blue:.3} blue");
    assert!(blue > 0.5, "the form's block isn't what was photographed ({blue:.3} blue)");
}

/// Static ink at once, the View's script late: declared in the HTML, the heading alone is not
/// taken for an older View's finished content.
#[tokio::test(flavor = "multi_thread")]
async fn a_page_declared_in_its_html_is_waited_for_despite_static_ink() {
    if !chrome_is_installed() {
        return;
    }
    let png = render("late-declared").await.unwrap();
    let (aspect, _, blue) = shape(&png);
    eprintln!("late start, declared in HTML: aspect {aspect:.2}, {blue:.3} blue");
    assert!(blue > 0.1, "the form's block isn't in the photograph ({blue:.3} blue)");
}

/// Every deadline a View taking part can reach ends in a failure, never in a photograph of a
/// form that was not ready and still: a View that went back to loading, one that never held
/// still, one that changed once enlarged (pass 2), and one whose page never finished loading.
mod deadlines {
    use super::*;

    async fn fails_with(form: &str, expected: &str) {
        if !chrome_is_installed() {
            return;
        }
        let started = Instant::now();
        let outcome = render_within(form, SHORT).await;
        eprintln!("{form}: {:?} after {:?}", outcome.as_ref().map(Vec::len), started.elapsed());
        assert_eq!(outcome.err().map(|e| e.to_string()).as_deref(), Some(expected), "{form}");
        // Well under the production render bound (30 s), so the short timeouts were the ones
        // applied; with room for Chrome's launch under parallel load, which alone took over 12 s.
        assert!(started.elapsed() < Duration::from_secs(25), "{form}: {:?}", started.elapsed());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn ready_then_loading_again_is_not_ready() {
        fails_with("relapse", "the form said it was loading and was not ready in time").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn ready_but_never_still_is_not_photographed() {
        fails_with("restless", "the form was ready but did not stop changing in time").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_enlarged_form_that_never_agrees_with_itself_is_not_photographed() {
        fails_with("rescaled-restless", "the enlarged form did not stop changing in time").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_form_that_changes_after_its_crop_was_measured_is_not_photographed() {
        fails_with("rescaled-reready", "the form changed after its crop was measured").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_page_that_never_finishes_loading_is_still_asked() {
        fails_with("hang-loading", "the form said it was loading and was not ready in time").await;
    }

    /// The same unfinished page with a View that is ready and still is photographed: the wait
    /// always gets two probes, even after the navigation used up the deadline.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_ready_form_on_a_page_that_never_finishes_loading_is_photographed() {
        if !chrome_is_installed() {
            return;
        }
        let png = render_within("hang-ready", SHORT).await.unwrap();
        let (_, _, blue) = shape(&png);
        assert!(blue > 0.5, "the form's block isn't what was photographed ({blue:.3} blue)");
    }
}
