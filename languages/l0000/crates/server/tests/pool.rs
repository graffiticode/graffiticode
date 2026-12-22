// SPDX-License-Identifier: MIT

//! The memory pool under load, measured. A counting allocator counts every byte this process
//! allocates (the server, its connections and the clients), and each scenario's peak is compared
//! with the pool's size: many heavy requests at once, a slow reader, dropped connections, and
//! ordinary traffic. The clients write and read raw HTTP from buffers made before the peak is
//! measured, so what is counted is the server's.
//!
//! The scenarios share the allocator's counts, so they run one at a time.

use std::alloc::{GlobalAlloc, Layout, System};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use graffiticode_l0000::{Compiler, L0000};
use l0000r_server::auth::{AuthContext, AuthError, TokenVerifier};
use l0000r_server::gateway::GoogleGateways;
use l0000r_server::pool::Pool;
use l0000r_server::{AppState, app};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

fn counted(more: usize) {
    let live = LIVE.fetch_add(more, Relaxed) + more;
    PEAK.fetch_max(live, Relaxed);
}

// SAFETY: every call goes to the system allocator as it came.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            counted(layout.size());
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        LIVE.fetch_sub(layout.size(), Relaxed);
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        // A reallocation may move: count the old and the new at once.
        counted(size);
        let moved = unsafe { System.realloc(ptr, layout, size) };
        if moved.is_null() {
            LIVE.fetch_sub(size, Relaxed);
        } else {
            LIVE.fetch_sub(layout.size(), Relaxed);
        }
        moved
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// One scenario at a time: they share the counts.
static SCENARIO: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const MIB: usize = 1024 * 1024;
/// What the server allocates beside what requests lease: its connections' buffers, tasks and
/// headers, and what the kernel doesn't count. Measured: see each scenario's report.
const UNLEASED: usize = 8 * MIB;

struct Nobody;

#[async_trait]
impl TokenVerifier for Nobody {
    async fn verify(&self, _token: &str) -> Result<AuthContext, AuthError> {
        Err(AuthError::rejected("401", "no tokens here"))
    }
}

struct Served {
    address: SocketAddr,
    pool: Arc<Pool>,
    _static_dir: tempfile::TempDir,
}

async fn serve(pool_size: usize) -> Served {
    let static_dir = tempfile::tempdir().unwrap();
    std::fs::write(static_dir.path().join("index.html"), "<!doctype html>").unwrap();
    let pool = Pool::new(pool_size);
    let keys = serde_json::from_value(json!({ "keys": [] })).unwrap();
    let state = AppState {
        compiler: Compiler::new(L0000),
        verifier: Arc::new(Nobody),
        gateways: Arc::new(GoogleGateways::with_keys("0000", &[], keys)),
        system_preview_direct: false,
        revision: None,
        request_room: l0000r_server::REQUEST_ROOM,
        pool: pool.clone(),
        lexicon: graffiticode_l0000::Lexicon::base_json().into(),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = app(state, static_dir.path());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Served { address, pool, _static_dir: static_dir }
}

/// `data {}..`: the request's data, as it came.
fn data_program() -> Value {
    json!({
        "1": { "tag": "RECORD", "elts": [] }, "2": { "tag": "DATA", "elts": [1] },
        "3": { "tag": "EXPRS", "elts": [2] }, "4": { "tag": "PROG", "elts": [3] }, "root": 4,
    })
}

/// `range 1 n 1..`: a list the evaluation makes.
fn range_program(n: usize) -> Value {
    json!({
        "1": { "tag": "NUM", "elts": ["1"] }, "2": { "tag": "NUM", "elts": [n.to_string()] },
        "3": { "tag": "NUM", "elts": ["1"] }, "4": { "tag": "RANGE", "elts": [1, 2, 3] },
        "5": { "tag": "EXPRS", "elts": [4] }, "6": { "tag": "PROG", "elts": [5] }, "root": 6,
    })
}

/// A compile's request, and the answer it should get, made before anything is measured.
struct Call {
    request: Vec<u8>,
    answer: Vec<u8>,
}

async fn call(code: Value, data: Value) -> Call {
    let compiler = Compiler::new(L0000);
    let compiled = compiler.compile(&code, &data, &Value::Null, Default::default()).await;
    let answer = graffiticode_l0000::json_text(&compiler.envelope(&compiled)).into_bytes();
    let body = graffiticode_l0000::json_text(&json!({ "code": code, "data": data }));
    Call { request: request("/compile", body.as_bytes(), None), answer }
}

fn request(path: &str, body: &[u8], declared: Option<usize>) -> Vec<u8> {
    let len = declared.unwrap_or(body.len());
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n\
         Content-Length: {len}\r\nConnection: close\r\n\r\n"
    );
    [head.as_bytes(), body].concat()
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    /// 200, with the answer expected.
    Answered,
    /// 503 with `Retry-After`.
    Busy,
    Other(u16),
}

/// Sends `call` and reads its reply, comparing the body with the answer as it arrives.
async fn exchange(address: SocketAddr, call: &Call) -> Outcome {
    let mut stream = TcpStream::connect(address).await.unwrap();
    stream.write_all(&call.request).await.unwrap();
    read_reply(&mut stream, &call.answer).await
}

async fn read_reply(stream: &mut TcpStream, answer: &[u8]) -> Outcome {
    let mut buffer = [0u8; 16 * 1024];
    let mut head = Vec::with_capacity(1024);
    let body_start = loop {
        let n = stream.read(&mut buffer).await.unwrap();
        assert!(n > 0, "the connection closed before the reply's head");
        head.extend_from_slice(&buffer[..n]);
        if let Some(at) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break at + 4;
        }
    };
    let text = String::from_utf8_lossy(&head[..body_start]).to_lowercase();
    let status: u16 = text[9..12].parse().unwrap();
    let mut seen = head.len() - body_start;
    let mut matches = head[body_start..] == answer[..seen.min(answer.len())];
    loop {
        let n = stream.read(&mut buffer).await.unwrap();
        if n == 0 {
            break;
        }
        matches &= answer.get(seen..seen + n) == Some(&buffer[..n]);
        seen += n;
    }
    match status {
        200 if matches && seen == answer.len() => Outcome::Answered,
        503 if text.contains("retry-after: 1\r\n") => Outcome::Busy,
        other => Outcome::Other(other),
    }
}

/// A connection that takes little before it is read: its socket's receive buffer is small, so
/// an answer it doesn't read stays with the server. (On loopback, macOS may still take up to
/// about 8 MiB into its socket buffers, so the answers it is sent are larger.)
async fn unread(address: SocketAddr) -> TcpStream {
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(16 * 1024).unwrap();
    socket.connect(address).await.unwrap()
}

/// The peak since `mark`, past what was allocated then.
fn mark() -> usize {
    let live = LIVE.load(Relaxed);
    PEAK.store(live, Relaxed);
    live
}

fn peak_since(base: usize) -> usize {
    PEAK.load(Relaxed).saturating_sub(base)
}

/// Waits for every lease to be given back.
async fn settled(pool: &Pool) -> Duration {
    let start = Instant::now();
    while pool.free() != pool.size() {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "{} of {} still leased",
            pool.size() - pool.free(),
            pool.size()
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    start.elapsed()
}

fn mib(bytes: usize) -> String {
    format!("{:.1} MiB", bytes as f64 / MIB as f64)
}

/// Many heavy compiles at once: those the pool hasn't the memory for are refused with 503 and
/// `Retry-After`, and every one is answered, exactly, once retried. The server's peak stays
/// within the pool and what it doesn't lease; without the pool it is many times that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn heavy_compiles_at_once_stay_within_the_pool() {
    let _one = SCENARIO.lock().await;
    let calls =
        Arc::new([call(data_program(), json!(vec![0; 100_000])).await, call(range_program(100_000), json!({})).await]);
    let mut pooled_peak = 0;
    for (name, size) in [("pooled", 64 * MIB), ("unpooled", 1 << 40)] {
        let served = serve(size).await;
        let base = mark();
        let mut clients = Vec::new();
        for i in 0..24 {
            let (calls, address) = (calls.clone(), served.address);
            clients.push(tokio::spawn(async move {
                let call = &calls[i % 2];
                let mut refused = 0;
                loop {
                    match exchange(address, call).await {
                        Outcome::Answered => return refused,
                        Outcome::Busy => refused += 1,
                        other => panic!("{other:?}"),
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }));
        }
        let mut refusals = 0;
        for client in clients {
            refusals += client.await.unwrap();
        }
        let peak = peak_since(base);
        settled(&served.pool).await;
        eprintln!("{name}: 24 heavy compiles answered, {refusals} refusals retried, peak {}", mib(peak));
        if name == "pooled" {
            assert!(refusals > 0, "the load should be more than the pool");
            assert!(peak <= size + UNLEASED, "peak {} in a pool of {}", mib(peak), mib(size));
            pooled_peak = peak;
        } else {
            assert_eq!(refusals, 0);
            assert!(peak > 2 * pooled_peak, "unpooled peak {}: the load isn't heavy", mib(peak));
        }
    }
}

/// A reader that doesn't read holds its answer's lease, and only that, until it has read it
/// all; the server answers others meanwhile from what is left.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_reader_holds_its_answers_lease_until_it_has_read_it() {
    let _one = SCENARIO.lock().await;
    let big = call(data_program(), json!(vec!["x".repeat(256 * 1024); 96])).await;
    let small = call(data_program(), json!([1, 2, 3])).await;
    let served = serve(256 * MIB).await;
    let base = mark();
    let mut slow = unread(served.address).await;
    slow.write_all(&big.request).await.unwrap();
    // The answer is made, and all but its text is given back, while nothing is read.
    let start = Instant::now();
    while served.pool.size() - served.pool.free() != big.answer.len() {
        if start.elapsed() > Duration::from_secs(20) {
            let leased = served.pool.size() - served.pool.free();
            panic!("{leased} leased; the reply: {:?}", read_reply(&mut slow, &big.answer).await);
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(served.pool.size() - served.pool.free(), big.answer.len(), "the answer's lease is held");
    for _ in 0..20 {
        assert_eq!(exchange(served.address, &small).await, Outcome::Answered);
    }
    assert_eq!(served.pool.size() - served.pool.free(), big.answer.len());
    assert_eq!(read_reply(&mut slow, &big.answer).await, Outcome::Answered);
    settled(&served.pool).await;
    let peak = peak_since(base);
    eprintln!("slow reader: answer {} held while unread, peak {}", mib(big.answer.len()), mib(peak));
    assert!(peak <= served.pool.size() + UNLEASED);
}

/// A dropped connection gives its lease back: while its body arrives, while it is compiled,
/// and while its answer is sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dropped_connection_gives_its_lease_back() {
    let _one = SCENARIO.lock().await;
    let served = serve(256 * MIB).await;
    // Its body declared, and half sent.
    let declared = 8 * MIB;
    let partial = request("/compile", &vec![b' '; declared / 2], Some(declared));
    let mut stream = TcpStream::connect(served.address).await.unwrap();
    stream.write_all(&partial).await.unwrap();
    let start = Instant::now();
    while served.pool.free() == served.pool.size() {
        assert!(start.elapsed() < Duration::from_secs(5), "the body's lease is taken before it is read");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    assert!(served.pool.size() - served.pool.free() >= declared);
    drop(stream);
    eprintln!("dropped while its body arrived: given back in {:?}", settled(&served.pool).await);

    // While it is compiled: a long evaluation.
    let long = call(range_program(1_000_000), json!({})).await;
    let timed = Instant::now();
    assert_eq!(exchange(served.address, &long).await, Outcome::Answered);
    let takes = timed.elapsed();
    settled(&served.pool).await;
    let mut stream = TcpStream::connect(served.address).await.unwrap();
    stream.write_all(&long.request).await.unwrap();
    tokio::time::sleep(takes / 4).await;
    assert!(served.pool.free() < served.pool.size(), "the evaluation holds a lease");
    drop(stream);
    let back = settled(&served.pool).await;
    eprintln!("dropped while compiled (it takes {takes:?}): given back in {back:?}");
    assert!(back < takes, "the evaluation stops when its connection is dropped");

    // While its answer is sent, unread.
    let big = call(data_program(), json!(vec!["x".repeat(256 * 1024); 96])).await;
    let mut stream = unread(served.address).await;
    stream.write_all(&big.request).await.unwrap();
    let start = Instant::now();
    while served.pool.size() - served.pool.free() != big.answer.len() {
        assert!(start.elapsed() < Duration::from_secs(20));
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    drop(stream);
    eprintln!("dropped while its answer was sent: given back in {:?}", settled(&served.pool).await);
}

/// Ordinary traffic, many small compiles at once, is never refused, and takes little.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ordinary_traffic_is_never_refused() {
    let _one = SCENARIO.lock().await;
    let calls = Arc::new([
        call(data_program(), json!({ "a": [1, 2, 3], "b": "text" })).await,
        call(range_program(100), json!({})).await,
    ]);
    // Production's pool: 75% of 512 MiB.
    let served = serve(384 * MIB).await;
    let base = mark();
    let mut clients = Vec::new();
    for i in 0..80 {
        let (calls, address) = (calls.clone(), served.address);
        clients.push(tokio::spawn(async move {
            for j in 0..10 {
                assert_eq!(exchange(address, &calls[(i + j) % 2]).await, Outcome::Answered);
            }
        }));
    }
    for client in clients {
        client.await.unwrap();
    }
    settled(&served.pool).await;
    let peak = peak_since(base);
    eprintln!("ordinary: 800 compiles, 80 at once, none refused, peak {}", mib(peak));
    assert!(peak <= 80 * graffiticode_l0000::memory::STEP + UNLEASED);
}

/// A request that needs more than the whole pool is too large, not busy: a retry can't help.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_larger_than_the_pool_is_too_large() {
    let _one = SCENARIO.lock().await;
    let huge = call(data_program(), json!(vec![0; 200_000])).await;
    let served = serve(4 * MIB).await;
    assert_eq!(exchange(served.address, &huge).await, Outcome::Other(413));
    settled(&served.pool).await;
}
