# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **Rust is production.** `crates/` is L0013 in Rust, which serves production (Cloud Run service `l0013r`). `packages/core` is the TypeScript compiler, kept as a test mirror of the Rust (`docs/typescript-reference-compilers.md`); it is its own npm project, which the release image never installs. `packages/view` is the React view.

## Commands

### Development
- **Install**: `npm ci` (the root: view and tooling), then `npm run mirror:install` (`npm ci --prefix packages/core`; `packages/core` is not a workspace)
- **Start dev server**: `npm run rust:build`, then `npm run rust:dev` (the Rust server on port 50013; expects local auth at 127.0.0.1:4100)
- **Build project**: `npm run build` (the view library and its embed bundle only)

### Linting & Formatting
- **Lint repo**: `npm run lint` (`eslint .`)
- **Lint the view**: `npm -w packages/view run lint`
- **Fix lint errors**: `npm run lint:fix`
- **Format**: `npm run format` (`prettier --write .`)

### Package Management
- **Build and pack**: `npm run pack` (builds, then packs `packages/view`)
- **Publish**: `npm run publish` (publishes `@graffiticode/l0013-view` with public access; the mirror is not published from here)

### Testing
`npm test` runs `test:mirror` (`npm --prefix packages/core test`: vitest over `packages/core/src/**/*.test.ts`, which `tsc` excludes from `dist/`), then `test:differential`. So far the mirror's only suite is `packages/core/src/chrome-egress.test.ts`: Chrome's ISOLATE-01 egress-proxy arguments (the PAC script, the background-traffic flags) and NSS database. `test:differential` regenerates the conformance fixtures from the mirror, fails if they differ, and runs `crates/core`'s tests against them; it also needs `npm ci` in `../l0000`.

### Deployment
- **Release**: `npm run deploy -- l0013r` from the graffiticode repository root (deploy CLI; entry in root `deploy.json`, image from `configs/Dockerfile.l0013r.yaml`, runtime `l0013r-run`). See "Deploying the Rust server" below. The service is sized for headless Chrome (**2Gi memory / 2 CPU / concurrency 4 / 300s timeout**); the deploy CLI passes only image, port, service account, env and pinned secrets, so scaling, CPU/memory, concurrency and timeout carry forward from the live service; change those with `gcloud run services update`.
- **View logs**: `npm run gcp:logs`

## Architecture

L0013 is a Graffiticode dialect — a child of `@graffiticode/l0000`. **Its purpose is to photograph (screenshot/thumbnail) the rendered form view of another Graffiticode item**: it renders an item in headless Chrome, crops content-aware, uploads a PNG to Firebase Storage, and returns the public URL. The npm side has the `packages/view` workspace and the `packages/core` mirror, its own npm project.

### Structure

- **`packages/core/`** — `@graffiticode/l0013`: the TypeScript compiler, a test mirror of the Rust. Its own npm project (own `package-lock.json`), not a workspace.
  - `src/lexicon.ts`: merges L0000's base lexicon with L0013's additions
  - `src/compiler.ts`: `Checker` and `Transformer` extending L0000's; the `SNAP` handler invokes `snap()` async, the modifier handlers normalize L0000 `Record` wrappers into a plain options object
  - `src/snap.ts`: **the side-effecting core** — render → content-aware crop → resize → upload. Node-only deps (puppeteer / sharp / firebase-admin) are imported **lazily** so that merely importing the compiler doesn't pull them in

- **`spec/`** (language root) — the spec, instructions, usage guide, schema, scope, template and examples. `tools/build-static.mjs <out dir>` turns it into the public spec assets (`spec.html` from spec-md, `instructions.md` merged with the published L0000 spec, `language-info.json`, plus `usage-guide.md` / `scope.json` / `schema.json` / `template.gc`). It imports no compiler and writes no `lexicon.json`: the Rust server serves `/lexicon.json` from the lexicon in its binary (`cargo run -q --example lexicon` prints it).

- **`packages/view/`** — `@graffiticode/l0013-view`: React (Vite + TypeScript + Tailwind) view, built on `@graffiticode/l0000-view`.
  - `src/components/form/Form.tsx`: language-specific form rendering
  - `embed/`: standalone HTML entry built by `vite.embed.config.ts` → `dist-embed/`, copied into `./static` for the Rust server

### Build pipeline

`npm run build` builds the view library (`build` → `dist/`) and its embed bundle (`build:embed` → `dist-embed/`). `npm run rust:static` (`tools/assemble-static.mjs`) builds the view, then writes the spec assets (`tools/build-static.mjs`) and the embed bundle into `./static`, which the Rust server serves. `npm run rust:fixtures` builds the mirror (`npm --prefix packages/core run build`) and regenerates the conformance fixtures from it.

### Language Functions

L0013 inherits the full L0000 base vocabulary (arithmetic, lists, lambdas, `map`/`filter`/`reduce`, pattern matching, tags — including L0000's own `hello`/`image`/`theme`/`id`) and adds a **screenshot vocabulary**. A program is `snap <opts>..`, where `<opts>` is built by chaining arity-2 modifier functions onto a base record `{}`; each modifier returns a plain object with one field set, so `snap` receives a plain options object.

| Function   | Arity | Description |
|------------|:-----:|-------------|
| `snap`     | 1 | Photograph an item's form view → `{ url, item }` |
| `item`     | 2 | The item id to capture (task + language are resolved from it) |
| `viewport` | 2 | Browser window the form lays out into (default 1024×768) |
| `slice`    | 2 | `"W:H"` → crop the densest band at that aspect (e.g. `"4:1"` wide, `"1:4"` tall) |
| `zoom`     | 2 | `0..1` zoom within a `slice`: `0` = frame all ink, `1` = densest region (max ink²/area) |
| `crop`     | 2 | Explicit clip rectangle (`{ x, y, width, height }`) — manual override |
| `width`    | 2 | Max output width (px); with `height`, a bounding box to fit inside |
| `height`   | 2 | Max output height (px) |

Examples (note the trailing `..` that applies the chain):
```
snap item "item123" {}..
snap width 240 item "item123" {}..
snap slice "4:1" item "item123" {}..
snap crop { x: 0 y: 0 width: 800 height: 600 } item "item123" {}..
```

### Capture pipeline (`snap.ts`)

`snap()` resolves the item id to its task + language (via the app's `/form/{itemId}` route), renders the form in headless Chrome (Puppeteer, `DEVICE_SCALE=2`, `SETTLE_MS=1500` to let the form paint), then:
- **Default crop**: trims to inked content (greyscale distance ≥ `INK_THRESHOLD` from background, padded by `INK_MARGIN`).
- **`slice "W:H"`**: content-aware crop. Analysis runs on a downscaled greyscale copy with an **integral image** (O(1) ink-sum per window) and a 2-D sliding-window search for the densest target-aspect rectangle. `zoom` interpolates the window's size between the full content box (`zoom 0` = all ink) and the **densest natural region** (`zoom 1`), then re-finds the densest position *inside* the zoom-0 frame. The `zoom 1` size is ink-derived: a size search picks the window maximizing **ink²/area** (ink × density) — the tightest box that still captures a dense cluster (e.g. the square bounding a pie chart), no fixed ratio.
- Resizes with **sharp** to fit `width`/`height`, encodes PNG, **uploads to Firebase Storage** at `thumbnails/{safe}.png`, and returns the public CDN URL plus base64.

### Data Flow

```
User Input → State Update → POST /compile → Compiler (`crates/core`) → snap [render/crop/upload, `crates/capture`] → Output Data → Form (view) → postMessage to parent
```

The embedded form supports iframe embedding and communicates with parent windows via postMessage.

### Environment Variables
- **Capture in the mirror (`snap.ts`)**; the Rust capture's are under "The Rust implementation":
  - `GRAFFITICODE_API_URL` (default `https://api.graffiticode.org`)
  - `GRAFFITICODE_APP_URL` (default `https://app.graffiticode.org`) — the app whose `/form/{itemId}` route is rendered
  - `THUMBNAIL_BUCKET` (default `graffiticode.appspot.com`) — Firebase Storage bucket for uploaded PNGs
  - Storage upload uses Application Default Credentials only: the runtime service account on Cloud Run; locally, `gcloud auth application-default login` (your own account). No service-account key file (`GRAFFITICODE_CREDENTIALS` is no longer read).
  - `PUPPETEER_EXECUTABLE_PATH` — Chrome binary override (set in the container)
  - `GC_SNAP_ACCESS_TOKEN` — fallback auth token used when rendering the target item
  - `HTTPS_PROXY` with `NODE_EXTRA_CA_CERTS` (set by the deploy CLI's `network` config, ISOLATE-01): Chrome is launched with a PAC script (`--proxy-pac-url`, a `data:` URL) that sends only `graffiticode.org` and `*.graffiticode.org` to the proxy, keeps loopback direct and sends everything else to a closed local port, with its background traffic off (`--disable-background-networking` and the rest), and a temporary `HOME` whose NSS database (built with `certutil`, from the image's `nss-tools`) trusts the proxy's CA (`src/chrome-egress.ts`; the Rust side is `crates/capture/src/egress.rs`). A proxy without a CA, or without `certutil`, fails the snap rather than launching a browser that can't verify anything

### Dependencies
- `@graffiticode/l0000` / `@graffiticode/l0000-view` (published) — base language / view, inherited by `core` / `view`
- **`puppeteer`** (headless Chrome render), **`sharp`** (crop/resize/PNG), **`firebase-admin`** (Storage upload) — the mirror only, lazy-loaded inside `snap.ts`. The release image never installs them; it carries Chromium for the Rust capture, which is why Cloud Run is sized at 2Gi/2CPU.

## The Rust implementation (`crates/`)

This directory holds **two implementations of L0013**. `crates/` is the language in Rust, which production runs (Cloud Run service `l0013r`). `packages/core` is the TypeScript compiler, kept as its test mirror; the TypeScript server that ran it is retired and deleted. `packages/view` and `spec/` serve the Rust server.

- `crates/core` (`graffiticode-l0013`) — the dialect and nothing side-effecting. `L0013` implements `Dialect` from `graffiticode-l0000`: the modifiers build an options record, and `snap` turns it into a `SnapRequest` and hands it to a `Camera` (a trait). `crop.rs` is the content-aware crop as a pure function of a greyscale scan. `lexicon()` is the base lexicon merged with `src/lexicon-additions.json`.
- `crates/capture` (`l0013-capture`) — the `Camera` that does the work, `ChromeCamera`: resolve the item, render its form in headless Chrome (`browser.rs`, over `chromiumoxide`), decide the crop, re-render at a higher device scale if the crop is smaller than the output, encode a PNG (`pixels.rs`, over `image`), and upload it (`storage.rs`). Every page it opens is in the **display-only capture context** (`CAPTURE_CONTEXT_SCRIPT`, set before any page script): the shared View loads its data and never recompiles, since a render grant allows only `GET /form` and `/data` (C5). The context also offers the **readiness protocol** (`readiness: 1`): a View that takes part (`@graffiticode/l0000-view` 0.6.3+) signals `loading` before it paints anything, `ready` once its Form has committed (from the effect of a component rendered after the Form, never from the load state), or `failed` (final; also when a load leaves nothing to render). Each new phase has a sequence number. The camera waits for `ready` plus one still probe interval before measuring the crop. For a View that takes part every other outcome is a failure: `failed`; no `ready` by the deadline; back to `loading`; `ready` but never still; any new signal after the crop was measured; or, at a higher scale, no two agreeing captures under the same `ready` within the re-capture bound. The page is always asked at least twice, even when a navigation that never finished used the whole deadline. The bounds are `Config::timeouts` (`Timeouts`: 30 s to render, 5 s to re-capture; tests shorten them). A page may also declare in its HTML (`<meta name="graffiticode-capture" content="readiness-1">`) so static ink before its View's script isn't judged. A page that has finished loading and painted ink without declaring is an older View, judged by its pixels as before (content appearing and holding still) — which takes a still "Loading…" placeholder for content: C-1, i4-l0013r, 2026-12-15. Storage is a trait too; `GoogleStorage` writes the bucket with application default credentials.
- `crates/server` (`l0013r-server`, binary `l0013r`) — `l0000r_server::serve(L0013::new(camera), lexicon())`. Routes, auth and static serving live in `languages/l0000/crates/server`.
- `tools/assemble-static.mjs` — writes the spec assets (`tools/build-static.mjs`) and `packages/view`'s embed bundle into `./static`, which the Rust server serves.
- `crates/core/examples/lexicon.rs` — test path only: prints the lexicon the server serves at `/lexicon.json` (`cargo run -q --example lexicon`).

**The Rust side depends on `languages/l0000` by relative path** (Cargo path dependencies on its kernel and server crates; the fixture generator uses its `node_modules` for the parser). Read "The Rust implementation" in `languages/l0000/CLAUDE.md` for how evaluation, values and the `Dialect` trait work.

```bash
cargo test            # everything; the Chrome tests skip, loudly, where no Chrome is installed
cargo test -p graffiticode-l0013        # the dialect and the crop algorithm: no browser, no network
cargo test -p l0013-capture --test chrome   # the pipeline against a real headless Chrome
npm run rust:build    # rust:static, then cargo build --release -p l0013r-server
npm run rust:dev      # cargo run -p l0013r-server on :50013 with AUTH_URL=http://127.0.0.1:4100
npm run rust:lint     # cargo clippy --all-targets -- -D warnings
npm run rust:fixtures # build packages/core, then regenerate tests/conformance/cases.json and src/lexicon-additions.json
```

Capture env vars (same meaning as the mirror's `snap.ts`, except `THUMBNAIL_BUCKET`, below): `GRAFFITICODE_API_URL`, `GRAFFITICODE_APP_URL`, `THUMBNAIL_BUCKET`, `GC_SNAP_ACCESS_TOKEN`, and `CHROME_PATH` (or `PUPPETEER_EXECUTABLE_PATH`) for the browser; with neither, Chrome is found on the system.

### What differs from the TypeScript

- **The caller's token.** The retired TypeScript server copied the request's token into `config`, where a program could read it with `get-var "config"`. Here it travels in the invocation's identity: `snap` gets it only when the server verified it, and no program can see it.
- **Pixels are not byte-identical.** The crop decision is the same algorithm, but it runs on a scan downscaled by the `image` crate, not `sharp`, and the final resize uses that crate's Lanczos filter. Crops can differ by a pixel and outputs by resampling. Nothing compares the two implementations' images.
- **Full-page capture** is done with raw DevTools commands (`Page.captureScreenshot` with a clip of the content size), because `chromiumoxide`'s own full-page mode resets the device scale this pipeline depends on.
- **One profile per browser.** Each snap launches Chrome with its own temporary profile, so concurrent snaps cannot collide.

### Tests

- `crates/core/tests/conformance.rs` — against the TypeScript compiler, for programs that never reach a successful `snap` (that would launch a browser and upload to production storage): the modifiers on their own, and `snap`'s refusals. Identical data and errors; no divergences.
- `crates/core/tests/dialect.rs` — `snap` with a fake camera: the request it builds, that only a verified token reaches it, and how a failure is reported.
- `crates/core/src/crop.rs` — the crop algorithm on synthetic pages.
- `crates/capture/tests/l0179.rs` — a command's capture of a real L0179 sheet under a render grant, through L0179's own View bundle with cold and cached assets: no `POST /compile`, and the settled sheet, not an error banner, in the photograph. Build the bundles with `node tools/build-capture-test-views.mjs` and set `L0179_VIEW_DIR` (and `L0179_RELEASED_VIEW_DIR` for the released View as the control); skipped, loudly, without them. Its stand-in API listens on `localhost:3100`, where the View sends its calls.
- `crates/capture/tests/l0187.rs` — the readiness protocol through L0187's own View bundle, its `/data` held 3 s: the capture shows all three stickies of C-1's board, at the default width and re-rendered at 4096. `L0187_VIEW_DIR` and `L0187_RELEASED_VIEW_DIR` (l0000-view 0.6.2, the control: it must still produce C-1's strip), from `node tools/build-capture-test-views.mjs l0187`; `L0187_CAPTURE_OUT` keeps the photographs. Shares port 3100 with `l0179.rs` (separate test binaries, run one after the other).
- `crates/capture/tests/readiness.rs` — the protocol against hand-written forms: small content after a held placeholder, an older View (judged by pixels, the placeholder photographed), `failed`, never ready (30 s), a View script arriving after load, and an HTML declaration with static ink. Its `deadlines` module, under short timeouts, fails each unready ending of a View that takes part: ready then loading again, ready but never still, an enlarged form that never agrees with itself, a form that changes after its crop was measured, and a page that never finishes loading; a ready, still form on such a page is still photographed.
- `crates/capture/tests/chrome.rs` — the whole pipeline with a real headless Chrome, a local server standing in for the API and app, and in-memory storage. It checks the trim, the output sizes, a slice, an explicit crop, the sharp re-render, and that tokens go where they should. **Nothing in the tests writes to real storage or renders a real item.**

### Deploying the Rust server

`deploy.json` has an `l0013r` entry (own service, `l0013r-run@graffiticode.iam.gserviceaccount.com`, image from `configs/Dockerfile.l0013r.yaml`; snapshot is this directory and `languages/l0000`; build step `cargo test --locked`, where the Chrome tests skip). The runtime image is Debian with Chromium and fonts, not distroless. Run the deploy with `CLOUDSDK_PYTHON` pointing at Python 3.10 or later (see `languages/l0000/CLAUDE.md`).

The service and account do not exist until provisioned. To do what `snap` does, the account needs `roles/storage.objectAdmin` on the thumbnail bucket (`graffiticode.appspot.com`), and the service needs the sizing Chrome requires (2 CPU, 2Gi, concurrency 4). Until it has the bucket role, every `snap` fails at the upload.

**`THUMBNAIL_BUCKET` has no default here** (interpreter plan A1b): unset, the Rust server refuses every `snap` before anything is resolved or rendered ("THUMBNAIL_BUCKET is not set"), so no run can overwrite production's `thumbnails/{item}.png` by accident. `GET /egress` reports the bucket in effect as `language.thumbnailBucket` (null when unset), so an evidence run checks it is the isolated bucket before its first capture. Only the production switch sets it to `graffiticode.appspot.com`, explicitly. (The mirror's `snap.ts` still defaults to the production bucket; it is never deployed.) The runtime image carries **GNU FreeFont only**, as the retired TypeScript image did, so captures render in the same faces as production's thumbnails; other font sets changed the View's UI text and shifted the content-aware crop.

**`L0013_CAPTURE_FAULTS` is for the C5d drive only** (`docs/c5d-snapshot-commands-plan.md`, slice 1 item 3; `crates/core/src/faults.rs`). The server refuses to start with it set when `K_SERVICE` is `l0013r`, the production service, as Broker refuses `BROKER_FAULTS` and the api `API_COMMAND_FAULTS`; a malformed value refuses startup too. It is a JSON map from a target command id to a fault, `{"c:<64 hex>": "<fault>"}`, set once on the drive revision (`l0013r-c5d-drive`) the run's commands pin and never changed during the run. A fault is **targeted and one-shot**: it fires only when the command session names that command (claim `cmd`) and its owner's fencing generation (claim `fg`) is 1, read from the session through the kernel's `ExecContext::command_claims` (not verified there; Policy verifies the session at every call). The sweeper's takeover (generation 2 or later, same revision, same map) runs the capture to completion, and an untargeted command is never touched.

- `exit-after-reserve`: the process exits (status 86, after logging `WARN capture fault <kind> command <id>`) once `reserve_capture` returns, before rendering.
- `exit-after-stage`: it exits after staging, before `invoke`.
- `stall-before-stage`: after rendering, before staging, the request is held open until the takeover is observed. Every 10 s it repeats `reserve_capture` for its occurrence under its generation-1 session; before a takeover that answers the recorded reservation, and after one Policy refuses it as `stale-generation`, the signal to continue to its own staging (which Policy refuses too). If nothing is refused within 240 s it logs `no-takeover` and continues. The 240 s is one monotonic deadline covering the sleeps and each probe's own wait: a probe still unanswered at the deadline is dropped (`probe unanswered at the bound`), so a slow or hanging Policy request can't hold the stall past it.

Unset or blank, nothing changes.

Rust conventions: `cargo fmt` (`rustfmt.toml`, 120 columns) and `cargo clippy --all-targets -- -D warnings` clean; `static/` and `target/` are gitignored build outputs; `src/lexicon-additions.json` and `tests/conformance/cases.json` are generated, not edited.
