// SPDX-License-Identifier: MIT

//! One headless Chrome, one page: enough to lay a form out and photograph it.

use std::path::Path;
use std::time::Duration;

use base64::Engine;
use chromiumoxide::browser::{Browser, BrowserConfig};
use chromiumoxide::cdp::browser_protocol::emulation::SetDeviceMetricsOverrideParams;
use chromiumoxide::cdp::browser_protocol::fetch::{
    ContinueRequestParams, EnableParams, EventRequestPaused, HeaderEntry, RequestPattern, RequestStage,
};
use chromiumoxide::cdp::browser_protocol::page::{CaptureScreenshotFormat, CaptureScreenshotParams, Viewport};
use chromiumoxide::page::Page;
use futures_util::StreamExt;
use tokio::task::JoinHandle;

use crate::CameraError;
use crate::egress::{QUIET_DISABLED_FEATURES, QUIET_SWITCHES, build_nss_db, chrome_egress};

/// The display-only capture context (C5), run in every document before its own scripts, so the
/// shared View (`@graffiticode/l0000-view`, `src/lib/capture.ts`) renders what it loads and never
/// recompiles. A recompile is a `POST /compile`, which a render grant never allows; its refusal
/// was what the camera photographed. Not writable or reconfigurable by the page.
///
/// It also offers the readiness protocol (`readiness: 1`). A View that supports it calls
/// `signal("loading")` before it paints anything, `signal("ready")` once its Form has committed,
/// or `signal("failed", reason)` when it cannot render; `failed` is final. The camera reads the
/// latest phase through `status()` ([`Session::probe`]). A View that never signals is an older
/// one: the camera falls back to judging readiness from the pixels alone.
pub const CAPTURE_CONTEXT_SCRIPT: &str = r#"(() => {
  let state = { phase: null, seq: 0, reason: null };
  const signal = (phase, reason) => {
    if (!["loading", "ready", "failed"].includes(phase) || state.phase === "failed" || state.phase === phase) return;
    state = { phase, seq: state.seq + 1, reason: phase === "failed" ? String(reason ?? "").slice(0, 200) : null };
  };
  const status = () => JSON.stringify(state);
  Object.defineProperty(window, "__graffiticodeCapture", {
    value: Object.freeze({ displayOnly: true, readiness: 1, signal, status }),
    writable: false, configurable: false, enumerable: false,
  });
})();"#;

/// A page may also declare that it takes part in its HTML, before any script or paint:
/// `<meta name="graffiticode-capture" content="readiness-1">`. Until its View signals, it
/// reads as loading. Only for a page whose View signals (`@graffiticode/l0000-view` 0.6.3 or
/// later): one that declares and never signals stops at the deadline.
macro_rules! declaration_meta {
    () => {
        r#"meta[name="graffiticode-capture"][content="readiness-1"]"#
    };
}
pub const DECLARATION_META: &str = declaration_meta!();

/// Reads the page's load state, any declaration in its HTML and the View's readiness signal,
/// as one JSON string.
const PROBE_SCRIPT: &str = concat!(
    r#"(() => {
  const context = window.__graffiticodeCapture;
  let status = null;
  try { status = context && typeof context.status === "function" ? JSON.parse(context.status()) : null; } catch {}
  const declared = document.querySelector('"#,
    declaration_meta!(),
    r#"') !== null;
  return JSON.stringify({ complete: document.readyState === "complete", declared, status });
})()"#
);

/// What a View has said about its readiness ([`CAPTURE_CONTEXT_SCRIPT`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Phase {
    Loading,
    Ready,
    Failed(String),
}

/// One reading of the page: whether it has finished loading, and the View's latest signal
/// (`None`: none yet) with its sequence number, which changes with every new phase.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Probe {
    pub complete: bool,
    pub phase: Option<Phase>,
    pub seq: u64,
}

impl Probe {
    fn parse(json: &str) -> Self {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else { return Self::default() };
        let complete = value["complete"].as_bool().unwrap_or(false);
        let status = &value["status"];
        let phase = match status["phase"].as_str() {
            Some("loading") => Some(Phase::Loading),
            Some("ready") => Some(Phase::Ready),
            Some("failed") => Some(Phase::Failed(status["reason"].as_str().unwrap_or_default().to_owned())),
            // Declared in the HTML, not yet signalled: loading.
            _ if value["declared"] == true => Some(Phase::Loading),
            _ => None,
        };
        Self { complete, phase, seq: status["seq"].as_u64().unwrap_or(0) }
    }
}

/// A rectangle in the page's own (CSS) pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CssRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub struct Session {
    browser: Browser,
    events: JoinHandle<()>,
    /// Adds a header to the page's requests to one origin ([`Session::send_header_to`]).
    interceptor: Option<JoinHandle<()>>,
    page: Page,
    // Each browser gets its own profile, so concurrent snaps never share one.
    _profile: tempfile::TempDir,
    // Behind the egress proxy: the HOME whose NSS database trusts the proxy's CA.
    _home: Option<tempfile::TempDir>,
}

impl Session {
    pub async fn launch(chrome: Option<&Path>) -> Result<Self, CameraError> {
        let profile = tempfile::Builder::new().prefix("l0013-chrome-").tempdir()?;
        // ISOLATE-01: with HTTPS_PROXY set, Chrome goes through the proxy and trusts its CA.
        let egress = chrome_egress(|name| std::env::var(name).ok())?;
        let mut config = BrowserConfig::builder()
            .no_sandbox()
            // Switch names without `--`: chromiumoxide adds it (a `--` here became `----x`, which
            // Chrome ignores).
            .args(["disable-setuid-sandbox", "disable-dev-shm-usage", "disable-gpu", "hide-scrollbars"])
            .args(QUIET_SWITCHES.iter().copied())
            .arg(("disable-features", QUIET_DISABLED_FEATURES))
            .args(egress.switches.iter().map(|(name, value)| (name.as_str(), value.as_str())))
            .user_data_dir(profile.path())
            // The window is sized per snap, through device metrics.
            .viewport(None);
        let home = match egress.ca {
            Some(ca) => {
                let home = tempfile::Builder::new().prefix("l0013-chrome-home-").tempdir()?;
                build_nss_db(home.path(), &ca)?;
                config = config.env("HOME", home.path().display().to_string());
                Some(home)
            }
            None => None,
        };
        if let Some(chrome) = chrome {
            config = config.chrome_executable(chrome);
        }
        let (browser, mut handler) = Browser::launch(config.build()?).await?;
        let events = tokio::spawn(async move { while handler.next().await.is_some() {} });
        let page = browser.new_page("about:blank").await?;
        let session = Self { browser, events, interceptor: None, page, _profile: profile, _home: home };
        // Every capture, a command's or a direct snap's, is display-only; set before the first
        // navigation, so it is in place before any of the form's scripts run.
        if let Err(e) = session.page.evaluate_on_new_document(CAPTURE_CONTEXT_SCRIPT).await {
            session.close().await;
            return Err(e.into());
        }
        Ok(session)
    }

    /// Adds `name: value` to every GET request the page makes to `origin` (scheme, host and
    /// port, no path), and to nothing else: other origins, other methods and preflights are
    /// continued untouched. For a render grant (C5), which must reach the API's `/form` and
    /// `/data` without ever appearing in a URL. Set before the first navigation.
    pub async fn send_header_to(&mut self, origin: &str, name: &str, value: &str) -> Result<(), CameraError> {
        let origin = origin.trim_end_matches('/').to_owned();
        let pattern =
            RequestPattern::builder().url_pattern(format!("{origin}/*")).request_stage(RequestStage::Request).build();
        let mut paused = self.page.event_listener::<EventRequestPaused>().await?;
        self.page.execute(EnableParams::builder().pattern(pattern).build()).await?;
        let page = self.page.clone();
        let (name, value) = (name.to_owned(), value.to_owned());
        let prefix = format!("{origin}/");
        self.interceptor = Some(tokio::spawn(async move {
            while let Some(event) = paused.next().await {
                let request = &event.request;
                let mut continued = ContinueRequestParams::builder().request_id(event.request_id.clone());
                if request.method == "GET" && request.url.starts_with(&prefix) {
                    let mut headers: Vec<HeaderEntry> = request
                        .headers
                        .inner()
                        .as_object()
                        .into_iter()
                        .flatten()
                        .filter(|(key, _)| !key.eq_ignore_ascii_case(&name))
                        .filter_map(|(key, v)| v.as_str().map(|v| HeaderEntry::new(key.clone(), v.to_owned())))
                        .collect();
                    headers.push(HeaderEntry::new(name.clone(), value.clone()));
                    continued = continued.headers(headers);
                }
                let Ok(params) = continued.build() else { continue };
                let _ = page.execute(params).await;
            }
        }));
        Ok(())
    }

    /// Sizes the window the page lays out into. Changing only the scale re-renders the same
    /// layout at a different pixel density.
    pub async fn set_window(&self, width: u32, height: u32, device_scale: f64) -> Result<(), CameraError> {
        self.page.execute(SetDeviceMetricsOverrideParams::new(width, height, device_scale, false)).await?;
        Ok(())
    }

    /// Loads `url`. Returns `false` if it had not finished loading within `timeout`; the page
    /// is left as it is, to be captured anyway.
    pub async fn goto(&self, url: &str, timeout: Duration) -> Result<bool, CameraError> {
        match tokio::time::timeout(timeout, self.page.goto(url)).await {
            Ok(loaded) => loaded.map(|_| true).map_err(Into::into),
            Err(_) => Ok(false),
        }
    }

    /// The page's load state and its View's readiness signal. A page between documents (its
    /// context destroyed by a navigation) reads as not loaded and silent.
    pub async fn probe(&self) -> Probe {
        match self.page.evaluate(PROBE_SCRIPT).await {
            Ok(result) => result.into_value::<String>().map(|json| Probe::parse(&json)).unwrap_or_default(),
            Err(_) => Probe::default(),
        }
    }

    /// A PNG of the whole page, including what is below the fold.
    pub async fn capture_page(&self) -> Result<Vec<u8>, CameraError> {
        let size = self.page.layout_metrics().await?.css_content_size;
        self.capture(CssRect { x: 0.0, y: 0.0, width: size.width.max(1.0), height: size.height.max(1.0) }).await
    }

    /// A PNG of one rectangle of the page, at the current device scale.
    pub async fn capture(&self, clip: CssRect) -> Result<Vec<u8>, CameraError> {
        let params = CaptureScreenshotParams {
            format: Some(CaptureScreenshotFormat::Png),
            clip: Some(Viewport { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1.0 }),
            capture_beyond_viewport: Some(true),
            ..Default::default()
        };
        let shot = self.page.execute(params).await?;
        let encoded: &str = shot.result.data.as_ref();
        Ok(base64::engine::general_purpose::STANDARD.decode(encoded)?)
    }

    pub async fn close(mut self) {
        if self.browser.close().await.is_err() {
            let _ = self.browser.kill().await;
        }
        let _ = self.browser.wait().await;
        if let Some(interceptor) = self.interceptor.take() {
            interceptor.abort();
        }
        self.events.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_probe_reads_the_phase_and_its_sequence() {
        let probe = Probe::parse(r#"{"complete":true,"status":{"phase":"ready","seq":2,"reason":null}}"#);
        assert_eq!(probe, Probe { complete: true, phase: Some(Phase::Ready), seq: 2 });
        let failed = Probe::parse(r#"{"complete":false,"status":{"phase":"failed","seq":3,"reason":"no data"}}"#);
        assert_eq!(failed.phase, Some(Phase::Failed("no data".into())));
        // A View that never signalled, and an unreadable page.
        assert_eq!(Probe::parse(r#"{"complete":true,"status":{"phase":null,"seq":0}}"#).phase, None);
        assert_eq!(Probe::parse("not json"), Probe::default());
        // Declared in the HTML: loading until the View says otherwise.
        let declared = Probe::parse(r#"{"complete":true,"declared":true,"status":{"phase":null,"seq":0}}"#);
        assert_eq!(declared.phase, Some(Phase::Loading));
        let then = Probe::parse(r#"{"complete":true,"declared":true,"status":{"phase":"ready","seq":2}}"#);
        assert_eq!(then.phase, Some(Phase::Ready));
    }
}
