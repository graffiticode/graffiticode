// SPDX-License-Identifier: MIT

//! The side-effecting half of L0013: render an item's form view in headless Chrome, crop it,
//! upload the PNG, and return its public URL.
//!
//! The crop is content-aware by default (trim to the inked content, or with a `slice` the
//! densest band of that aspect; see [`graffiticode_l0013::crop`]). An explicit `crop` is a
//! fixed clip instead.

mod browser;
pub mod egress;
pub mod pixels;
pub mod storage;

use std::path::PathBuf;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use graffiticode_l0013::crop::{INK_THRESHOLD, Scan, content_rect, parse_aspect};
use graffiticode_l0013::{Camera, SnapRequest, Snapshot};
use image::imageops::FilterType;
use serde_json::Value as Json;
use sha1::{Digest, Sha1};

pub use crate::browser::DECLARATION_META;
use crate::browser::{CssRect, Phase, Session};
pub use crate::storage::{GoogleStorage, Storage};

pub use graffiticode_l0013::CameraError;

/// The window a form lays out into unless a snap says otherwise. Most forms fill the window.
/// The most browsers that run at once: one a capture, and the l0013r service takes at most four
/// requests at a time (its Cloud Run concurrency, set on the service). Each is a process of its
/// own, outside what the server's requests lease, so the server's memory pool is smaller by
/// [`SESSION_MEMORY`] for each. Raising the service's concurrency means raising this.
pub const MAX_SESSIONS: usize = 4;
/// What one browser takes, at most: production's peak is about 550 MiB for five at once, the
/// server included.
pub const SESSION_MEMORY: usize = 256 * 1024 * 1024;
const VIEWPORT: (u32, u32) = (1024, 768);
const DEVICE_SCALE: f64 = 2.0;
/// When the crop is smaller than the requested output, resizing would enlarge it into a blur.
/// The form is a DOM, not a fixed raster, so it is re-rendered at a higher device scale and
/// only the crop re-captured: the pixels are real. This caps that scale.
const MAX_DEVICE_SCALE: f64 = 8.0;
/// Time for the page to repaint after a change of device scale.
const RERENDER: Duration = Duration::from_millis(250);
/// Readiness is the pixels appearing and going still: the form posts no signal to wait for,
/// and its network idles well before its content paints. These are the width of the frame
/// compared, the least ink that counts as real content, and the gap between samples. The
/// width must be large enough that small content (a lone digit in a corner) still registers.
const PROBE_WIDTH: u32 = 512;
const PROBE_MIN_INK: usize = 4;
const PROBE_INTERVAL: Duration = Duration::from_millis(250);
/// A last paint buffer once the content is stable.
const SETTLE: Duration = Duration::from_millis(250);
/// The width of the copy the crop is decided from; positioning does not need full resolution.
const SCAN_WIDTH: u32 = 512;
/// Width : height of an explicit crop given no height.
const CROP_ASPECT: f64 = 4.0 / 3.0;

/// How the camera decided the form was ready.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Readiness {
    /// A View taking part said `ready` (this signal, by its sequence number), and its pixels
    /// then held still. A View taking part reaches no other outcome: anything short of this by
    /// the deadline is a failure.
    Signalled(u64),
    /// An older View, which never signals: content appeared and held still.
    Inferred,
    /// An older View that never settled by the deadline; captured anyway, as always.
    TimedOut,
}

/// Two samples of the same size that differ nowhere by more than the ink threshold.
fn still(before: &[u8], after: &[u8]) -> bool {
    before.len() == after.len() && before.iter().zip(after).all(|(a, b)| a.abs_diff(*b) <= INK_THRESHOLD)
}

#[derive(Clone, Debug)]
pub struct Config {
    /// The API whose `/form` route renders a bare form.
    pub api_url: String,
    /// The app whose resolver maps an item id to its task and language.
    pub app_url: String,
    /// The Chrome to run; found on the system if not given.
    pub chrome: Option<PathBuf>,
    /// A token to render with when the request carries none. For running the server alone.
    pub fallback_token: Option<String>,
    /// How long a form is waited for. The defaults in production; tests shorten them.
    pub timeouts: Timeouts,
}

/// The bounds on waiting for a form.
#[derive(Clone, Copy, Debug)]
pub struct Timeouts {
    /// Loading the page and the form rendering, together.
    pub render: Duration,
    /// A View taking part being ready and still again after a change of scale.
    pub recapture: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self { render: Duration::from_secs(30), recapture: Duration::from_secs(5) }
    }
}

impl Config {
    /// `GRAFFITICODE_API_URL`, `GRAFFITICODE_APP_URL`, `CHROME_PATH` (or
    /// `PUPPETEER_EXECUTABLE_PATH`) and `GC_SNAP_ACCESS_TOKEN`.
    pub fn from_env() -> Self {
        let var = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        Self {
            api_url: var("GRAFFITICODE_API_URL").unwrap_or_else(|| "https://api.graffiticode.org".to_owned()),
            app_url: var("GRAFFITICODE_APP_URL").unwrap_or_else(|| "https://app.graffiticode.org".to_owned()),
            chrome: var("CHROME_PATH").or_else(|| var("PUPPETEER_EXECUTABLE_PATH")).map(PathBuf::from),
            fallback_token: var("GC_SNAP_ACCESS_TOKEN"),
            timeouts: Timeouts::default(),
        }
    }
}

/// The bucket thumbnails are stored in: `THUMBNAIL_BUCKET`, or none. There is no default:
/// without it the server refuses every capture rather than write to production's bucket
/// (interpreter plan A1b), and only a production release names that bucket, explicitly.
pub fn bucket_from_env() -> Option<String> {
    std::env::var("THUMBNAIL_BUCKET").ok().map(|b| b.trim().to_owned()).filter(|b| !b.is_empty())
}

pub struct ChromeCamera<S> {
    config: Config,
    http: reqwest::Client,
    storage: S,
}

impl<S: Storage> ChromeCamera<S> {
    pub fn new(config: Config, http: reqwest::Client, storage: S) -> Self {
        Self { config, http, storage }
    }

    /// Resolves an item id to its task (and language) through the app's server-side resolver.
    /// It works for a public item with no token and for the owner's own item with theirs.
    async fn resolve(&self, item: &str, credential: Credential<'_>) -> Result<(String, Option<String>), CameraError> {
        let app = &self.config.app_url;
        let url = format!("{app}/api/form/resolve");
        let mut request = self.http.get(&url).query(&[("id", item)]);
        match credential {
            Credential::None => {}
            Credential::User(token) => request = request.header("Authorization", token),
            // Its own header, never Authorization: the resolver's render context (C5).
            Credential::Grant(grant) => request = request.header(RENDER_GRANT_HEADER, grant),
        }
        let response = request.send().await?;
        if !response.status().is_success() {
            return Err(format!("could not resolve item {item}: HTTP {} from {url}", response.status().as_u16()).into());
        }
        let body: Json = response.json().await?;
        // The resolver echoes the id as the task id when it finds nothing.
        let task = body["taskId"].as_str().filter(|task| !task.is_empty() && *task != item);
        let Some(task) = task else {
            return Err(format!(
                "item {item} not found at {app} — wrong environment? Point GRAFFITICODE_APP_URL at where the item lives."
            )
            .into());
        };
        if body["allowed"] == false {
            return Err(format!(
                "item {item} resolved (task {task}) but its task is not public and no valid owner token was supplied."
            )
            .into());
        }
        Ok((task.to_owned(), body["lang"].as_str().map(str::to_owned)))
    }

    /// A greyscale sample of the page, for comparing frames. The whole page, not the window: a
    /// form may render its content below the fold.
    async fn sample(&self, session: &Session) -> Result<Vec<u8>, CameraError> {
        let frame = pixels::decode(&session.capture_page().await?)?;
        Ok(pixels::scan(&frame, PROBE_WIDTH, FilterType::Triangle).0)
    }

    /// Waits until the form is ready to photograph, by `deadline`.
    ///
    /// A View that takes part in the readiness protocol (`browser::CAPTURE_CONTEXT_SCRIPT`)
    /// says `loading` before it paints anything, so its placeholder is never taken for content:
    /// it is ready once it has said `ready` and its pixels then hold still for one probe
    /// interval. Anything else by the deadline is a failure: `failed`, never saying `ready`, going
    /// back to `loading`, or never holding still.
    ///
    /// A page that has finished loading and painted ink without having declared is an older
    /// View: for it, readiness is inferred from the pixels as before, content appearing and
    /// going still. Nothing else is judged, so a slow start is never mistaken for an older View:
    /// a blank page, however long it stays blank, is waited for (a View declares before it
    /// paints), and so is a page still loading. A page whose HTML paints before its View's
    /// script has run declares in that HTML ([`DECLARATION_META`]).
    ///
    /// The page is always asked at least twice (two samples to compare), however the deadline
    /// was spent (a navigation that never finished can use all of it), so a View taking part is
    /// never photographed without having been asked, and one that is ready and still is not
    /// failed for its page's slow loading.
    async fn wait_for_render(&self, session: &Session, deadline: Instant) -> Result<Readiness, CameraError> {
        // The previous sample, and the signal it was taken under (`None`: an older View).
        let mut previous: Option<(Option<u64>, Vec<u8>)> = None;
        // The latest thing a View taking part said; `Some` once it has said anything.
        let mut said: Option<Phase> = None;
        for probes in 1.. {
            let probe = session.probe().await;
            match &probe.phase {
                Some(Phase::Failed(reason)) => return Err(format!("the form could not render: {reason}").into()),
                Some(Phase::Loading) => previous = None,
                Some(Phase::Ready) => {
                    let luma = self.sample(session).await?;
                    if let Some((Some(seq), before)) = &previous
                        && *seq == probe.seq
                        && still(before, &luma)
                    {
                        return Ok(Readiness::Signalled(probe.seq));
                    }
                    previous = Some((Some(probe.seq), luma));
                }
                None if probe.complete && said.is_none() => {
                    let luma = self.sample(session).await?;
                    let background = luma.first().copied().unwrap_or(0);
                    let ink = luma.iter().filter(|&&p| p.abs_diff(background) > INK_THRESHOLD).count();
                    if ink >= PROBE_MIN_INK && matches!(&previous, Some((None, before)) if still(before, &luma)) {
                        return Ok(Readiness::Inferred);
                    }
                    previous = Some((None, luma));
                }
                // Silent: not loaded yet, between documents, or (having spoken) not answering.
                None => previous = None,
            }
            if probe.phase.is_some() {
                said = probe.phase;
            }
            if probes >= 2 && Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(PROBE_INTERVAL).await;
        }
        match said {
            None => Ok(Readiness::TimedOut),
            Some(Phase::Ready) => Err("the form was ready but did not stop changing in time".into()),
            Some(_) => Err("the form said it was loading and was not ready in time".into()),
        }
    }

    /// For a View taking part, after a photograph: it must still be at the very `ready` the
    /// camera waited for. Any other signal since (loading again, a new `ready`, `failed`) means
    /// the photograph, or the crop measured from it, may not be of the finished form.
    async fn still_ready(&self, session: &Session, seq: u64) -> Result<(), CameraError> {
        let probe = session.probe().await;
        match probe.phase {
            Some(Phase::Ready) if probe.seq == seq => Ok(()),
            Some(Phase::Failed(reason)) => Err(format!("the form could not render: {reason}").into()),
            _ => Err("the form changed after its crop was measured".into()),
        }
    }

    /// After a change of device scale, for a View taking part: the View must still be at the
    /// `ready` (`seq`) the crop was measured under, and the clip is taken only once two
    /// captures of it agree. Anything else by the deadline is a failure, never an earlier frame.
    async fn recapture(
        &self,
        session: &Session,
        clip: CssRect,
        seq: u64,
        deadline: Instant,
    ) -> Result<Vec<u8>, CameraError> {
        let mut previous: Option<Vec<u8>> = None;
        for probes in 1.. {
            let probe = session.probe().await;
            match probe.phase {
                Some(Phase::Failed(reason)) => return Err(format!("the form could not render: {reason}").into()),
                Some(Phase::Ready) if probe.seq == seq => {
                    let png = session.capture(clip).await?;
                    let luma = pixels::scan(&pixels::decode(&png)?, PROBE_WIDTH, FilterType::Triangle).0;
                    if matches!(&previous, Some(before) if still(before, &luma)) {
                        // The agreeing capture, and the View still where it was when it was taken.
                        self.still_ready(session, seq).await?;
                        return Ok(png);
                    }
                    previous = Some(luma);
                }
                _ => return Err("the form changed after its crop was measured".into()),
            }
            if probes >= 2 && Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(PROBE_INTERVAL).await;
        }
        Err("the enlarged form did not stop changing in time".into())
    }

    /// Lays the form out, waits for it, and takes the photograph: the finished PNG.
    async fn photograph(&self, session: &Session, url: &str, request: &SnapRequest) -> Result<Vec<u8>, CameraError> {
        let dimension = |value: Option<f64>, default: u32| match value {
            Some(v) if v >= 1.0 => v.round() as u32,
            _ => default,
        };
        let (window_w, window_h) =
            (dimension(request.viewport.width, VIEWPORT.0), dimension(request.viewport.height, VIEWPORT.1));
        let bound = |value: Option<f64>| value.map(|v| (v.round().max(1.0)) as u32);
        let (max_w, max_h) = (bound(request.width), bound(request.height));

        session.set_window(window_w, window_h, DEVICE_SCALE).await?;
        let deadline = Instant::now() + self.config.timeouts.render;
        if !session.goto(url, self.config.timeouts.render).await? {
            tracing::warn!(item = %request.item, "the form did not finish loading in time; capturing anyway");
        }
        let readiness = self.wait_for_render(session, deadline).await?;
        if readiness == Readiness::TimedOut {
            tracing::warn!(item = %request.item, "the form did not stop changing in time; capturing anyway");
        }
        // The `ready` a View taking part is held to from here on.
        let signalled = match readiness {
            Readiness::Signalled(seq) => Some(seq),
            Readiness::Inferred | Readiness::TimedOut => None,
        };
        tokio::time::sleep(SETTLE).await;

        if request.crop.is_set() {
            // A manual override: a fixed clip in the form's own pixels, anchored at the top.
            let width = request.crop.width.unwrap_or(f64::from(window_w)).min(f64::from(window_w));
            let height = request.crop.height.unwrap_or((width / CROP_ASPECT).round()).min(f64::from(window_h));
            let clip = CssRect { x: request.crop.x.unwrap_or(0.0), y: request.crop.y.unwrap_or(0.0), width, height };
            let shot = session.capture(clip).await?;
            if let Some(seq) = signalled {
                self.still_ready(session, seq).await?;
            }
            return pixels::finish(&pixels::decode(&shot)?, None, max_w, max_h);
        }

        // Pass 1, measure: capture the whole form and decide the crop.
        let shot = session.capture_page().await?;
        if let Some(seq) = signalled {
            self.still_ready(session, seq).await?;
        }
        let shot = pixels::decode(&shot)?;
        let (luma, scan_w, scan_h) = pixels::scan(&shot, SCAN_WIDTH, FilterType::Lanczos3);
        let aspect = request.slice.as_deref().and_then(parse_aspect);
        let scan = Scan { width: scan_w, height: scan_h, luma: &luma };
        let rect = content_rect(scan, shot.width(), shot.height(), aspect, request.zoom);

        // How far would the final resize have to enlarge this crop to fill the output?
        let enlarge = match (max_w, max_h) {
            (None, None) => f64::from(pixels::DEFAULT_OUTPUT_WIDTH) / f64::from(rect.width),
            (w, h) => {
                let by = |bound: Option<u32>, side: u32| bound.map_or(0.0, |b| f64::from(b) / f64::from(side));
                by(w, rect.width).max(by(h, rect.height))
            }
        };
        let render_scale = (DEVICE_SCALE * enlarge.max(1.0)).min(MAX_DEVICE_SCALE);
        if render_scale <= DEVICE_SCALE + 1e-6 {
            // The crop is already at least output-sized: extract it and shrink.
            return pixels::finish(&shot, Some(rect), max_w, max_h);
        }
        // Pass 2, enlarge and re-capture. Device scale does not reflow the layout, so the crop
        // is the same rectangle of the form; only its pixel density changes.
        let css = |capture_px: u32| (f64::from(capture_px) / DEVICE_SCALE).round();
        let clip = CssRect {
            x: css(rect.left),
            y: css(rect.top),
            width: css(rect.width).max(1.0),
            height: css(rect.height).max(1.0),
        };
        session.set_window(window_w, window_h, render_scale).await?;
        tokio::time::sleep(RERENDER).await;
        let sharp = match signalled {
            // A View taking part is held to its signal at the new scale too.
            Some(seq) => self.recapture(session, clip, seq, Instant::now() + self.config.timeouts.recapture).await?,
            None => session.capture(clip).await?,
        };
        let sharp = pixels::decode(&sharp)?;
        pixels::finish(&sharp, None, max_w, max_h)
    }
}

/// The header a render grant travels in, to the app's resolver and the API, and nowhere else.
pub const RENDER_GRANT_HEADER: &str = "Graffiticode-Render-Grant";

/// What a form is rendered with: nothing (a public item), a user's token, or, under a command,
/// Policy's render grant (C5). Never two at once.
#[derive(Clone, Copy)]
enum Credential<'a> {
    None,
    User(&'a str),
    Grant(&'a str),
}

impl<'a> Credential<'a> {
    /// A grant when the request carries one, and only then; otherwise the user's token, or the
    /// configured fallback.
    fn of(request: &'a SnapRequest, fallback: Option<&'a str>) -> Self {
        match (&request.render_grant, request.token.as_deref().or(fallback)) {
            (Some(grant), _) => Self::Grant(grant.token()),
            (None, Some(token)) => Self::User(token),
            (None, None) => Self::None,
        }
    }

    /// The token a form URL may carry: a user's only. A grant never goes in a URL.
    fn url_token(self) -> Option<&'a str> {
        match self {
            Self::User(token) => Some(token),
            _ => None,
        }
    }
}

/// The API's origin, which a render grant is sent to.
fn origin_of(api_url: &str) -> Result<String, CameraError> {
    let url = reqwest::Url::parse(api_url)?;
    Ok(url.origin().ascii_serialization())
}

/// The bare form, from the API's route (the app's mounts a sign-in shell around it). A public
/// task renders with no token; a private one when the token is its owner's.
fn form_url(api_url: &str, task: &str, lang: Option<&str>, token: Option<&str>) -> Result<String, CameraError> {
    let mut url = reqwest::Url::parse(&format!("{api_url}/form"))?;
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("id", task);
        if let Some(lang) = lang {
            query.append_pair("lang", lang);
        }
        if let Some(token) = token {
            query.append_pair("access_token", token);
        }
    }
    Ok(url.into())
}

/// Where an item's thumbnail is kept. The path is stable: each snap overwrites the last.
fn object_path(item: &str) -> String {
    let safe: String =
        item.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
    format!("thumbnails/{safe}.png")
}

#[async_trait]
impl<S: Storage> Camera for ChromeCamera<S> {
    fn untracked_memory(&self) -> usize {
        MAX_SESSIONS * SESSION_MEMORY
    }

    fn status(&self) -> Option<Json> {
        Some(serde_json::json!({ "thumbnailBucket": self.storage.bucket() }))
    }

    /// A command's capture (C5 decision 9): resolved, rendered and cropped exactly as `snap`
    /// does, and stored nowhere. Policy stages it and Broker publishes it.
    async fn render(&self, request: SnapRequest) -> Result<Vec<u8>, CameraError> {
        let started = Instant::now();
        let credential = Credential::of(&request, self.config.fallback_token.as_deref());
        let (task, lang) = self.resolve(&request.item, credential).await?;
        let url = form_url(&self.config.api_url, &task, lang.as_deref(), credential.url_token())?;
        let mut session = Session::launch(self.config.chrome.as_deref()).await?;
        // A grant reaches the API's /form and /data in its header, added by the browser to that
        // origin's GET requests only; the form URL carries no token.
        if let Credential::Grant(grant) = credential {
            let origin = origin_of(&self.config.api_url)?;
            if let Err(e) = session.send_header_to(&origin, RENDER_GRANT_HEADER, grant).await {
                session.close().await;
                return Err(e);
            }
        }
        let photographed = self.photograph(&session, &url, &request).await;
        session.close().await;
        let png = photographed?;
        tracing::info!(item = %request.item, capture_ms = started.elapsed().as_millis() as u64, bytes = png.len(), "render");
        Ok(png)
    }

    async fn snap(&self, request: SnapRequest) -> Result<Snapshot, CameraError> {
        let started = Instant::now();
        // Refused before any rendering when there is nowhere to store the capture.
        self.storage.ready()?;
        // A direct snap never carries a grant: it renders as its caller.
        let credential = match Credential::of(&request, self.config.fallback_token.as_deref()) {
            Credential::Grant(_) => return Err("a render grant is only for a command's capture".into()),
            credential => credential,
        };
        let (task, lang) = self.resolve(&request.item, credential).await?;
        let url = form_url(&self.config.api_url, &task, lang.as_deref(), credential.url_token())?;

        let session = Session::launch(self.config.chrome.as_deref()).await?;
        let photographed = self.photograph(&session, &url, &request).await;
        session.close().await;
        let png = photographed?;
        let captured = started.elapsed();

        let public_url = self.storage.put_png(&object_path(&request.item), &png).await?;
        tracing::info!(
            item = %request.item,
            capture_ms = captured.as_millis() as u64,
            total_ms = started.elapsed().as_millis() as u64,
            bytes = png.len(),
            "snap"
        );
        // The stored object is overwritten in place, so a fixed URL would be served stale. The
        // content hash changes the URL exactly when the image changes.
        let version = &hex::encode(Sha1::digest(&png))[..16];
        Ok(Snapshot { url: format!("{public_url}?v={version}"), item: request.item })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_form_url_carries_the_task_and_whatever_else_is_known() {
        assert_eq!(form_url("https://api.example", "task1", None, None).unwrap(), "https://api.example/form?id=task1");
        assert_eq!(
            form_url("https://api.example", "a+b", Some("0166"), Some("tok en")).unwrap(),
            "https://api.example/form?id=a%2Bb&lang=0166&access_token=tok+en"
        );
    }

    /// With no bucket a snapshot is refused before anything is resolved or rendered: the Chrome
    /// named here doesn't exist, so the error can only be the bucket's. The camera reports the
    /// (missing) bucket for `/egress`.
    #[tokio::test]
    async fn without_a_bucket_a_snapshot_is_refused_before_rendering() {
        let config = Config {
            api_url: "https://api.invalid".to_owned(),
            app_url: "https://app.invalid".to_owned(),
            chrome: Some(PathBuf::from("/nonexistent/chrome")),
            fallback_token: None,
            timeouts: Timeouts::default(),
        };
        let camera =
            ChromeCamera::new(config, reqwest::Client::new(), GoogleStorage::new(reqwest::Client::new(), None));
        assert_eq!(camera.status(), Some(serde_json::json!({ "thumbnailBucket": null })));
        let request = SnapRequest { item: "item-1".to_owned(), ..Default::default() };
        let refused = camera.snap(request).await.unwrap_err();
        assert!(refused.to_string().contains("THUMBNAIL_BUCKET is not set"), "{refused}");
    }

    #[test]
    fn a_thumbnail_path_is_safe_whatever_the_item_is_called() {
        assert_eq!(object_path("abc-123_X"), "thumbnails/abc-123_X.png");
        assert_eq!(object_path("../etc/passwd"), "thumbnails/___etc_passwd.png");
        assert_eq!(object_path("a b/ç"), "thumbnails/a_b__.png");
    }
}
