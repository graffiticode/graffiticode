// SPDX-License-Identifier: MIT

//! The memory pool under load, measured. A counting allocator counts every byte this process
//! allocates (the server, its connections and the clients), and each scenario's peak is compared
//! with the pool's size: many heavy requests at once, a slow reader, dropped connections, and
//! ordinary traffic. The clients write and read raw HTTP from buffers made before the peak is
//! measured, so what is counted is the server's. Then what the pool must never cost: a compile
//! that has written always answers what it wrote, and every answer, errors and preflight's
//! included, is leased before it is made.
//!
//! The scenarios share the allocator's counts, so they run one at a time.

use std::alloc::{GlobalAlloc, Layout, System};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use axum::http::HeaderMap;
use graffiticode_l0000::{
    Ast, Compiler, Diagnostic, Dialect, Evaluator, L0000, NodeId, Op, PolicyClient, PolicySnapshot, ProtectedCall,
    ProtectedCallError, ProtectedFunction, ProtectedKind, RevisionIdentity, SnapshotRequest, Value as Data,
};
use l0000r_server::auth::{AuthContext, AuthError, TokenVerifier};
use l0000r_server::gateway::{CallerRefused, GatewayVerifier, GoogleGateways};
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

/// Any token is user `u1`'s.
struct Anyone;

#[async_trait]
impl TokenVerifier for Anyone {
    async fn verify(&self, _token: &str) -> Result<AuthContext, AuthError> {
        Ok(AuthContext { uid: Some("u1".to_owned()) })
    }
}

/// Every caller is the gateway.
struct Gateway;

#[async_trait]
impl GatewayVerifier for Gateway {
    async fn verify(&self, _headers: &HeaderMap) -> Result<(), CallerRefused> {
        Ok(())
    }
}

struct Served {
    address: SocketAddr,
    pool: Arc<Pool>,
    _static_dir: tempfile::TempDir,
}

async fn serve(pool_size: usize) -> Served {
    let keys = serde_json::from_value(json!({ "keys": [] })).unwrap();
    let gateways = Arc::new(GoogleGateways::with_keys("0000", &[], keys));
    serve_with(Compiler::new(L0000), Pool::new(pool_size), Arc::new(Nobody), gateways).await
}

async fn serve_with(
    compiler: Compiler,
    pool: Arc<Pool>,
    verifier: Arc<dyn TokenVerifier>,
    gateways: Arc<dyn GatewayVerifier>,
) -> Served {
    let static_dir = tempfile::tempdir().unwrap();
    std::fs::write(static_dir.path().join("index.html"), "<!doctype html>").unwrap();
    let state = AppState {
        compiler,
        verifier,
        gateways,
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

/// How a client meets a 503.
#[derive(Clone, Copy, Debug)]
enum Retrying {
    /// Waits the `Retry-After` it is given (1 s).
    AsTold,
    /// Tries again at once.
    AtOnce,
}

/// Many heavy compiles at once, more than the pool holds: they are served in order, those that
/// must wait for memory waiting for it rather than failing, so every one is answered, exactly,
/// whether its client waits as told when it is refused or retries at once. The server's peak
/// stays within the pool and what it doesn't lease; without the pool it is many times that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn heavy_compiles_at_once_stay_within_the_pool_and_all_finish() {
    let _one = SCENARIO.lock().await;
    let calls =
        Arc::new([call(data_program(), json!(vec![0; 100_000])).await, call(range_program(100_000), json!({})).await]);
    let mut pooled_peak = 0;
    for (name, size) in [("pooled", 64 * MIB), ("unpooled", 1 << 40)] {
        let served = serve(size).await;
        let base = mark();
        let start = Instant::now();
        let mut clients = Vec::new();
        for i in 0..24 {
            let (calls, address) = (calls.clone(), served.address);
            let retrying = if i % 4 < 2 { Retrying::AsTold } else { Retrying::AtOnce };
            clients.push(tokio::spawn(async move {
                let call = &calls[i % 2];
                let mut refused = 0;
                loop {
                    match exchange(address, call).await {
                        Outcome::Answered => return (retrying, refused),
                        Outcome::Busy => refused += 1,
                        other => panic!("{other:?}"),
                    }
                    if let Retrying::AsTold = retrying {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                }
            }));
        }
        let (mut as_told, mut at_once) = (0, 0);
        for client in clients {
            match client.await.unwrap() {
                (Retrying::AsTold, refused) => as_told += refused,
                (Retrying::AtOnce, refused) => at_once += refused,
            }
        }
        let took = start.elapsed();
        let peak = peak_since(base);
        settled(&served.pool).await;
        assert_eq!(served.pool.waiting_requests(), 0);
        eprintln!(
            "{name}: 24 heavy compiles answered in {took:?}; refused {as_told} times for clients that wait as told, \
             {at_once} for clients that retry at once; peak {}",
            mib(peak)
        );
        if name == "pooled" {
            assert!(peak <= size + UNLEASED, "peak {} in a pool of {}", mib(peak), mib(size));
            assert!(took < Duration::from_secs(30), "the compiles took {took:?}");
            pooled_peak = peak;
        } else {
            assert_eq!(as_told + at_once, 0);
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
    // Production's pool: its share of 512 MiB.
    let served = serve(512 * MIB / 100 * l0000r_server::pool::POOL_SHARE).await;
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

/// A dialect that writes and then makes something large: `save-it` writes through the broker,
/// and `big n` is a string of `n` bytes, which the kernel doesn't lease.
struct Writer {
    protected: Vec<(String, ProtectedFunction)>,
}

impl Writer {
    fn new() -> Self {
        Writer { protected: vec![("SAVE_IT".to_owned(), ProtectedFunction::new("save-it", ProtectedKind::Write))] }
    }
}

#[async_trait]
impl Dialect for Writer {
    fn lang_id(&self) -> &str {
        "9999"
    }

    async fn eval(&self, cx: &mut Evaluator<'_>, id: NodeId, op: &Op, elts: &[NodeId]) -> Option<Data> {
        match op.tag() {
            "SAVE_IT" => {
                let occurrence_id = cx.exec().next_occurrence(&format!("n{id}"));
                let call = ProtectedCall {
                    function: "save-it".to_owned(),
                    op: "toy.write".to_owned(),
                    payload: json!(1),
                    occurrence_id,
                };
                Some(match cx.exec().invoke(&call).await {
                    Ok(receipt) => Data::from_json(&receipt),
                    Err(err) => Data::from(format!("refused: {err}")),
                })
            }
            "BIG" => {
                let n = cx.eval_arg(id, elts, 0).await.to_json().and_then(|n| n.as_u64()).unwrap_or(0);
                Some(Data::from("x".repeat(n as usize)))
            }
            _ => None,
        }
    }

    fn protected_functions(&self) -> &[(String, ProtectedFunction)] {
        &self.protected
    }

    fn registry_version(&self) -> Option<u32> {
        Some(6)
    }
}

/// A broker whose every write succeeds, counted.
#[derive(Clone, Default)]
struct Broker {
    writes: Arc<AtomicUsize>,
    /// When set, each write takes all the pool has left, as other requests might.
    exhausts: Arc<Mutex<Option<Arc<Pool>>>>,
    held: Arc<Mutex<Vec<Arc<l0000r_server::pool::Budget>>>>,
}

#[async_trait]
impl PolicyClient for Broker {
    async fn snapshot(&self, _request: SnapshotRequest<'_>) -> Result<PolicySnapshot, ProtectedCallError> {
        Ok(PolicySnapshot { allowed: vec!["save-it".to_owned()], session_token: Some("s1".to_owned()), bind: None })
    }

    async fn invoke(&self, _session_token: &str, _call: &ProtectedCall) -> Result<Value, ProtectedCallError> {
        self.writes.fetch_add(1, Relaxed);
        if let Some(pool) = self.exhausts.lock().unwrap().as_ref() {
            use graffiticode_l0000::memory::Lease;
            let holder = l0000r_server::pool::Budget::new(pool);
            holder.grow(pool.free());
            self.held.lock().unwrap().push(holder);
        }
        Ok(json!({ "status": "succeeded", "steps": ["items"] }))
    }
}

/// A dialect whose every program has a thousand errors of 10,000 bytes each, the most a compile
/// reports.
struct Noisy;

#[async_trait]
impl Dialect for Noisy {
    fn lang_id(&self) -> &str {
        "9999"
    }

    /// A thousand errors of 10,000 bytes: the kernel keeps the first thousand, and says there
    /// were more (1,001 in all).
    fn check(&self, _ast: &Ast, errors: &mut graffiticode_l0000::Findings) {
        errors.extend((0..1000).map(|i| Diagnostic::new(format!("{i:05}{}", "x".repeat(9_995)))));
    }
}

fn revision() -> RevisionIdentity {
    RevisionIdentity { revision: Some("l9999-r1".into()), image_digest: Some(format!("sha256:{}", "1".repeat(64))) }
}

/// `[save-it 1, big n]..`: a write, then `n` bytes.
fn write_program(n: usize) -> Value {
    json!({
        "1": { "tag": "NUM", "elts": ["1"] }, "2": { "tag": "SAVE_IT", "elts": [1] },
        "3": { "tag": "NUM", "elts": [n.to_string()] }, "4": { "tag": "BIG", "elts": [3] },
        "5": { "tag": "LIST", "elts": [2, 4] }, "6": { "tag": "EXPRS", "elts": [5] },
        "7": { "tag": "PROG", "elts": [6] }, "root": 7,
    })
}

/// `big n..`: `n` bytes, and no write.
fn big_program(n: usize) -> Value {
    json!({
        "1": { "tag": "NUM", "elts": [n.to_string()] }, "2": { "tag": "BIG", "elts": [1] },
        "3": { "tag": "EXPRS", "elts": [2] }, "4": { "tag": "PROG", "elts": [3] }, "root": 4,
    })
}

/// A request from user `u1` on a connection, which may write.
fn signed_in(code: Value) -> Vec<u8> {
    let body = json!({ "code": code, "data": {}, "auth": "token", "connectionId": "conn-1" });
    request("/compile", graffiticode_l0000::json_text(&body).as_bytes(), None)
}

/// Sends a request and reads all of its reply: its status, and its body as JSON.
async fn post(address: SocketAddr, request: &[u8]) -> (u16, Value) {
    let mut stream = TcpStream::connect(address).await.unwrap();
    stream.write_all(request).await.unwrap();
    let mut reply = Vec::new();
    stream.read_to_end(&mut reply).await.unwrap();
    let at = reply.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
    let status = String::from_utf8_lossy(&reply[9..12]).parse().unwrap();
    (status, serde_json::from_slice(&reply[at..]).unwrap_or(Value::Null))
}

async fn writer(pool: Arc<Pool>) -> (Served, Broker) {
    let broker = Broker::default();
    let compiler = Compiler::new(Writer::new()).with_policy(broker.clone()).with_revision(revision());
    (serve_with(compiler, pool, Arc::new(Anyone), Arc::new(Gateway)).await, broker)
}

/// What a compile that wrote answered: what it wrote, and the error in place of its data.
fn wrote(answer: &Value, error: &str) {
    assert_eq!(
        answer["effects"],
        json!([{ "fn": "save-it", "op": "toy.write", "status": "succeeded", "steps": ["items"] }])
    );
    assert_eq!(answer["data"], Value::Null);
    assert_eq!(answer["errors"][0]["message"], error, "{answer}");
}

/// A compile that wrote, and whose data is more than the pool can ever hold, answers what it
/// wrote, with the error in place of its data, whether the data was too large to make (32 MiB)
/// or only to send (6 MiB, its JSON and its text with it). It is never run again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_compile_that_wrote_answers_its_write_when_its_output_is_too_large() {
    let _one = SCENARIO.lock().await;
    for (made, error) in [
        (32 * MIB, "The program's values take too much memory."),
        (6 * MIB, "The program's output is too large to send."),
    ] {
        let (served, broker) = writer(Pool::new(16 * MIB)).await;
        let (status, answer) = post(served.address, &signed_in(write_program(made))).await;
        assert_eq!(status, 200);
        wrote(&answer, error);
        assert_eq!(broker.writes.load(Relaxed), 1);
        assert_eq!(served.pool.overdrafts(), 0, "the answer was made from the room reserved before the write");
        settled(&served.pool).await;
    }
}

/// Holds an unread answer of 16 MiB: it takes 48 while it is made, its value, its JSON and its
/// text, and 16 once it is.
async fn hold_16_mib(served: &Served) -> TcpStream {
    let mut slow = unread(served.address).await;
    slow.write_all(&signed_in(big_program(16 * MIB))).await.unwrap();
    let start = Instant::now();
    loop {
        let leased = served.pool.size() - served.pool.free();
        if (16 * MIB..17 * MIB).contains(&leased) {
            return slow;
        }
        assert!(start.elapsed() < Duration::from_secs(20), "{} leased", mib(leased));
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// A compile that wrote, and whose answer the pool hasn't the memory for in time, answers what
/// it wrote, not a bare 503. It is never run again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_compile_that_wrote_answers_its_write_when_memory_runs_out() {
    let _one = SCENARIO.lock().await;
    let (served, broker) = writer(Pool::waiting(56 * MIB, Duration::from_millis(300))).await;
    let mut slow = hold_16_mib(&served).await;
    // Writing, then making 16 MiB: it needs 48, and 40 are left.
    let (status, answer) = post(served.address, &signed_in(write_program(16 * MIB))).await;
    assert_eq!(status, 200);
    wrote(&answer, "The language server was too busy to send the program's output.");
    assert_eq!(answer["errors"][0]["reason"], "unavailable");
    assert_eq!(broker.writes.load(Relaxed), 1);
    assert_eq!(served.pool.overdrafts(), 0, "the answer was made from the room reserved before the write");
    let mut rest = Vec::new();
    slow.read_to_end(&mut rest).await.unwrap();
    assert!(rest.starts_with(b"HTTP/1.1 200"));
    settled(&served.pool).await;
}

/// A compile that wrote, in a pool its write left with nothing else to give, answers its write,
/// and nothing beyond the pool. (What freeing its evaluation gives back usually covers the
/// answer; the case where only the reserved room does is `an_acted_compiles_answer_is_made_from_
/// the_room_reserved_for_it`, in the server's own tests.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_compile_that_wrote_answers_its_write_when_the_write_leaves_the_pool_empty() {
    let _one = SCENARIO.lock().await;
    let pool = Pool::waiting(64 * MIB, Duration::from_millis(300));
    let (served, broker) = writer(pool.clone()).await;
    // The write takes everything the pool has left.
    *broker.exhausts.lock().unwrap() = Some(pool.clone());
    let (status, answer) = post(served.address, &signed_in(write_program(4 * MIB))).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["effects"][0]["status"], "succeeded", "{answer}");
    assert_eq!(answer["data"], Value::Null);
    assert_eq!(broker.writes.load(Relaxed), 1);
    assert_eq!(served.pool.overdrafts(), 0, "the answer was made from the room reserved before the write");
    broker.held.lock().unwrap().clear();
    settled(&served.pool).await;
}

/// A request whose memory doesn't come in time is refused with 503 once its wait is over, and
/// one whose connection is dropped while it waits leaves the queue.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn waiting_for_memory_is_bounded_and_ends_with_the_connection() {
    let _one = SCENARIO.lock().await;
    let wait = Duration::from_millis(300);
    let (served, _) = writer(Pool::waiting(56 * MIB, wait)).await;
    let _slow = hold_16_mib(&served).await;
    // It needs 48, and 40 are left.
    let big = signed_in(big_program(16 * MIB));
    let timed = Instant::now();
    let (status, _) = post(served.address, &big).await;
    let waited = timed.elapsed();
    assert_eq!(status, 503);
    assert!(waited >= wait && waited < wait + Duration::from_secs(2), "waited {waited:?}");
    assert_eq!(served.pool.waiting_requests(), 0);

    let (served, _) = writer(Pool::waiting(56 * MIB, Duration::from_secs(60))).await;
    let mut slow = hold_16_mib(&served).await;
    let mut waiting = TcpStream::connect(served.address).await.unwrap();
    waiting.write_all(&big).await.unwrap();
    let start = Instant::now();
    while served.pool.waiting_requests() == 0 {
        assert!(start.elapsed() < Duration::from_secs(20), "the second request waits");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    drop(waiting);
    let start = Instant::now();
    while served.pool.waiting_requests() != 0 {
        assert!(start.elapsed() < Duration::from_secs(5), "a dropped request leaves the queue");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    eprintln!("refused after waiting {waited:?}; a dropped waiter left the queue in {:?}", start.elapsed());
    let mut rest = Vec::new();
    slow.read_to_end(&mut rest).await.unwrap();
    settled(&served.pool).await;
}

/// A compile's errors are part of its answer's lease: a thousand of 10,000 bytes are too large
/// for a pool of 16 MiB, though their text alone isn't, and fit in one of 64.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answers_errors_are_leased() {
    let _one = SCENARIO.lock().await;
    let body = graffiticode_l0000::json_text(&json!({ "code": data_program(), "data": {} }));
    for (size, errors) in [(16 * MIB, 1), (64 * MIB, 1001)] {
        let served = serve_with(Compiler::new(Noisy), Pool::new(size), Arc::new(Nobody), Arc::new(Gateway)).await;
        let (status, answer) = post(served.address, &request("/compile", body.as_bytes(), None)).await;
        assert_eq!(status, 200);
        let reported = answer["errors"].as_array().unwrap();
        assert_eq!(reported.len(), errors, "in a pool of {}", mib(size));
        if errors == 1 {
            assert_eq!(reported[0]["message"], "The program's output is too large to send.");
        }
        settled(&served.pool).await;
    }
}

/// A model compile's errors are leased with its answer, as a compile's are.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_models_errors_are_leased() {
    let _one = SCENARIO.lock().await;
    let body = graffiticode_l0000::json_text(&json!({ "code": data_program(), "data": {}, "form": "model" }));
    for (size, errors) in [(16 * MIB, 1), (64 * MIB, 1001)] {
        let served = serve_with(Compiler::new(Noisy), Pool::new(size), Arc::new(Nobody), Arc::new(Gateway)).await;
        let (status, answer) = post(served.address, &request("/compile", body.as_bytes(), None)).await;
        assert_eq!(status, 200);
        assert_eq!(answer["model"], Value::Null);
        let reported = answer["errors"].as_array().unwrap();
        assert_eq!(reported.len(), errors, "in a pool of {}", mib(size));
        if errors == 1 {
            assert_eq!(reported[0]["message"], "The program's output is too large to send.");
        }
        settled(&served.pool).await;
    }
}

/// Preflight's answer is leased as a compile's is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_preflights_answer_is_leased() {
    let _one = SCENARIO.lock().await;
    let body = json!({ "stage": "s0", "lang": "9999", "code": data_program(), "config": {} });
    let body = graffiticode_l0000::json_text(&body);
    for (size, status) in [(16 * MIB, 413), (64 * MIB, 200)] {
        let compiler = Compiler::new(Noisy).with_revision(revision());
        let served = serve_with(compiler, Pool::new(size), Arc::new(Nobody), Arc::new(Gateway)).await;
        let (answered, answer) = post(served.address, &request("/preflight", body.as_bytes(), None)).await;
        assert_eq!(
            answered,
            status,
            "in a pool of {}: {}",
            mib(size),
            &answer.to_string()[..200.min(answer.to_string().len())]
        );
        if status == 200 {
            assert_eq!(answer["data"]["errors"].as_array().unwrap().len(), 1001);
        }
        settled(&served.pool).await;
    }
}

/// A thousand errors of 10,000 bytes, through each route that answers them: the server's peak
/// stays within the pool. The errors are made before they can be leased, and counted as soon
/// as the compile returns. (From the review of dc618b0f, which measured 19.7, 29.3 and 29.7
/// MiB here.)
#[tokio::test]
async fn many_errors_stay_within_the_pool_on_every_route() {
    use axum::http::Request;
    use tower::ServiceExt;
    let _one = SCENARIO.lock().await;
    let mut worst = 0;
    for (path, model) in [("/compile", true), ("/compile", false), ("/preflight", false)] {
        for size in [16 * MIB, 22 * MIB] {
            let pool = Pool::new(size);
            let state = AppState {
                compiler: Compiler::new(Noisy).with_revision(revision()),
                verifier: Arc::new(Nobody),
                gateways: Arc::new(Gateway),
                system_preview_direct: false,
                revision: None,
                request_room: l0000r_server::REQUEST_ROOM,
                pool: pool.clone(),
                lexicon: "{}".into(),
            };
            let dir = tempfile::tempdir().unwrap();
            let server = app(state, dir.path());
            let mut payload = json!({"code":data_program(),"data":{},"lang":"9999","stage":"s0","config":{}});
            if model {
                payload["form"] = json!("model");
            }
            let req = Request::builder()
                .method("POST")
                .uri(path)
                .header("Content-Type", "application/json")
                .body(axum::body::Body::from(payload.to_string()))
                .unwrap();
            let base = mark();
            let res = server.oneshot(req).await.unwrap();
            let peak = peak_since(base);
            eprintln!("{path} (model: {model}): {}, peak {} in a pool of {}", res.status(), mib(peak), mib(size));
            worst = worst.max(peak.saturating_sub(size));
        }
    }
    assert_eq!(worst, 0, "a peak past its pool by {}", mib(worst));
}

/// An answer's data is put in its envelope, not copied there: in a pool with room for its JSON
/// but not its text, making the envelope costs no more than what was read and evaluated, as in
/// a pool too small to make it at all. (A copy would add the data's size, 8 MiB here.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answers_data_is_not_copied_into_its_envelope() {
    let _one = SCENARIO.lock().await;
    let big = call(data_program(), json!(vec!["x".repeat(256 * 1024); 32])).await;
    let mut peaks = Vec::new();
    // 40 MiB: refused before its envelope is made; 44 MiB: made, then too large to write.
    for size in [40, 44] {
        let served = serve(size * MIB).await;
        let base = mark();
        assert_eq!(exchange(served.address, &big).await, Outcome::Other(200), "the too-large answer");
        peaks.push(peak_since(base));
        settled(&served.pool).await;
    }
    eprintln!("data not copied: peak {} without its envelope, {} with it", mib(peaks[0]), mib(peaks[1]));
    assert!(peaks[1] < peaks[0] + MIB, "making the envelope took {} more", mib(peaks[1] - peaks[0]));
}

struct Independent;

#[async_trait]
impl Dialect for Independent {
    fn lang_id(&self) -> &str {
        "9999"
    }
    fn input_independent(&self, _: &Ast) -> bool {
        true
    }
}

/// A request waits for memory, while an earlier one holds most of the pool and its answer is
/// live: what the waiting request holds then is all leased, and the peak stays within the pool.
/// (From the review of ba234337, which measured 38.8 and 33.9 MiB in a 32 MiB pool.)
async fn waits_holding_only_what_it_leased(compiler: Compiler, payload: Value, available: usize) {
    use axum::http::Request;
    use graffiticode_l0000::memory::{Grant, Lease};
    use l0000r_server::pool::Budget;
    use tower::ServiceExt;
    let _one = SCENARIO.lock().await;
    let pool = Pool::new(32 * MIB);
    let prior = Budget::new(&pool);
    let used = pool.size() - available;
    assert_eq!(prior.grow(used), Grant::Granted);
    let dir = tempfile::tempdir().unwrap();
    let router = app(
        AppState {
            compiler,
            verifier: Arc::new(Nobody),
            gateways: Arc::new(Gateway),
            system_preview_direct: false,
            revision: None,
            request_room: l0000r_server::REQUEST_ROOM,
            pool: pool.clone(),
            lexicon: "{}".into(),
        },
        dir.path(),
    );
    let request = Request::builder()
        .method("POST")
        .uri("/compile")
        .header("Content-Type", "application/json")
        .body(axum::body::Body::from(payload.to_string()))
        .unwrap();
    let base = mark();
    let existing = vec![1u8; used];
    let task = tokio::spawn(router.oneshot(request));
    while pool.waiting_requests() == 0 && !task.is_finished() {
        tokio::task::yield_now().await;
    }
    let total = LIVE.load(Relaxed).saturating_sub(base);
    let peak = peak_since(base);
    let leased = pool.size() - pool.free();
    eprintln!(
        "pool={} prior={} waiting={} total_live={} total_leased={} peak={}",
        mib(pool.size()),
        mib(used),
        pool.waiting_requests(),
        mib(total),
        mib(leased),
        mib(peak)
    );
    drop(std::hint::black_box(existing));
    drop(prior);
    let _result = task.await.unwrap().unwrap();

    assert!(total <= leased + MIB, "live memory exceeds leases by {}", mib(total.saturating_sub(leased)));
    assert!(peak <= pool.size() + MIB, "peak exceeds pool by {}", mib(peak.saturating_sub(pool.size())));
}
/// A check's errors are leased as they are reported, not after.
#[tokio::test]
async fn a_checks_errors_are_leased_as_they_are_reported() {
    waits_holding_only_what_it_leased(Compiler::new(Noisy), json!({"code":data_program(),"data":{}}), 3 * MIB).await;
}
/// A value model's JSON is leased before it is made, and stays leased until it is answered.
#[tokio::test]
async fn a_value_models_json_is_leased_before_it_is_made() {
    waits_holding_only_what_it_leased(
        Compiler::new(Independent),
        json!({"code":range_program(100_000),"form":"model","data":{}}),
        14 * MIB,
    )
    .await;
}

/// An evaluation's errors are leased as they are reported: a small program that adds one
/// 9,500-byte string to each of 1,200 numbers, one after another (`map`), each error quoting it.
#[tokio::test]
async fn an_evaluations_errors_are_leased_as_they_are_reported() {
    let code = json!({
        "1": { "tag": "STR", "elts": ["Q".repeat(9_500)] }, "2": { "tag": "IDENT", "elts": ["x"] },
        "3": { "tag": "LIST", "elts": [2] }, "4": { "tag": "ADD", "elts": [1, 2] },
        "5": { "tag": "LAMBDA", "elts": [3, 4] }, "6": { "tag": "NUM", "elts": ["0"] },
        "7": { "tag": "NUM", "elts": ["1200"] }, "8": { "tag": "NUM", "elts": ["1"] },
        "9": { "tag": "RANGE", "elts": [6, 7, 8] }, "10": { "tag": "MAP", "elts": [5, 9] },
        "11": { "tag": "EXPRS", "elts": [10] }, "12": { "tag": "PROG", "elts": [11] }, "root": 12,
    });
    waits_holding_only_what_it_leased(Compiler::new(L0000), json!({ "code": code, "data": {} }), 3 * MIB).await;
}

/// A dialect that reports a thousand structured errors of 9,500 bytes.
struct StructuredCheck;

#[async_trait]
impl Dialect for StructuredCheck {
    fn overrides(&self, op: &Op) -> bool {
        *op == Op::Prog
    }
    fn lang_id(&self) -> &str {
        "9999"
    }

    async fn eval(&self, cx: &mut Evaluator<'_>, _id: NodeId, op: &Op, _: &[NodeId]) -> Option<Data> {
        if *op != Op::Prog {
            return None;
        }
        for _ in 0..1000 {
            cx.report_diagnostic(Diagnostic::new("x".repeat(9500)));
        }
        Some(Data::Undefined)
    }
}

/// Structured errors are leased as `report`'s are. (From the review of c90b7f23, which measured
/// 38.3 MiB in a 32 MiB pool.)
#[tokio::test]
async fn structured_errors_are_leased_as_they_are_reported() {
    waits_holding_only_what_it_leased(
        Compiler::new(StructuredCheck),
        json!({"code":data_program(),"data":{}}),
        3 * MIB,
    )
    .await;
}

/// A dialect whose structured errors each carry the stage's name, 9,500 bytes here.
struct StageCheck;

#[async_trait]
impl Dialect for StageCheck {
    fn overrides(&self, op: &Op) -> bool {
        *op == Op::Prog
    }
    fn lang_id(&self) -> &str {
        "9999"
    }
    async fn eval(&self, cx: &mut Evaluator<'_>, _: NodeId, _: &Op, _: &[NodeId]) -> Option<Data> {
        for _ in 0..1000 {
            let stage = cx.exec().stage().map(str::to_owned);
            cx.report_diagnostic(Diagnostic { stage, ..Diagnostic::new("failure") });
        }
        Some(Data::Undefined)
    }
}

/// Every text of a structured error is weighed and leased, its stage too. (From the review of
/// 7e4f3b43, which measured 38.3 MiB in a 32 MiB pool.)
#[tokio::test]
async fn every_text_of_a_structured_error_is_leased() {
    waits_holding_only_what_it_leased(
        Compiler::new(StageCheck),
        json!({ "code": data_program(), "data": {}, "stage": "s".repeat(9500) }),
        3 * MIB,
    )
    .await;
}
