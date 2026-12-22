// SPDX-License-Identifier: MIT

//! The memory an instance's requests share.
//!
//! Each request leases what it is about to allocate from one [`Pool`] (its [`Budget`], which the
//! kernel grows through [`graffiticode_l0000::memory::Memory`]) and holds it until its response
//! has been sent or the request is dropped. The instance never allocates more for requests than
//! the pool holds, however many it is given.
//!
//! Requests are served in the order they came. A request the pool hasn't the memory for now
//! waits for it ([`Budget::acquire`]), up to [`WAIT`] from when it came, rather than failing:
//! the server gives back what it had leased for the attempt and runs it again once the memory
//! is there (an attempt that has acted is never run again). While a request waits, younger ones
//! lease nothing more and queue behind it, and the oldest waiting request may turn away younger
//! waiting ones to free what they hold. So the oldest request always gets what it needs,
//! once what older ones hold comes back, and requests that each hold part of the pool can't
//! keep one another from finishing. A request still waiting at [`WAIT`], or turned away, is
//! refused with 503 and `Retry-After`. Cloud Run doesn't send a refused request elsewhere, and
//! doesn't scale on memory: the caller retries.
//!
//! The pool is a share of the container's memory limit ([`POOL_SHARE`]); the rest is for what
//! isn't counted: the process, its buffers, the allocator's slack, and what the language runs
//! beside it ([`graffiticode_l0000::Dialect::untracked_memory`], L0013's Chromium).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use graffiticode_l0000::memory::{Grant, Lease, Memory, Short};
use tokio::sync::Notify;
use tokio::time::Instant;

/// The share of the container's memory limit the pool takes, in hundredths. What it doesn't
/// count reached 125 MiB beyond a 384 MiB pool under heavy load on Linux (one run in eight left
/// 3 MiB of a 512 MiB container), so a third is left for it.
pub const POOL_SHARE: usize = 65;
/// The container's memory limit, when none can be read (Cloud Run's least that runs a language).
const DEFAULT_LIMIT: usize = 512 * 1024 * 1024;
/// The longest a request waits for memory, from when it came.
pub const WAIT: Duration = Duration::from_secs(5);

pub struct Pool {
    size: usize,
    wait: Duration,
    tickets: AtomicU64,
    state: Mutex<State>,
    /// Told whenever memory is given back or a waiting request is turned away.
    changed: Notify,
    /// Answers made beyond their reservation ([`Budget::overdraw`]).
    overdrafts: AtomicUsize,
}

struct State {
    free: usize,
    /// The requests waiting for memory, by ticket (oldest first).
    waiting: BTreeMap<u64, Weak<Budget>>,
}

impl State {
    /// Whether the request with `ticket` may take `bytes` now: if the pool has them and no older
    /// request waits. Requests that come while others wait queue behind them rather than take
    /// what the oldest is waiting for, and later be turned away for it.
    fn may_take(&self, ticket: u64, bytes: usize) -> bool {
        bytes <= self.free && self.waiting.first_key_value().is_none_or(|(&oldest, _)| oldest >= ticket)
    }
}

impl Pool {
    pub fn new(size: usize) -> Arc<Pool> {
        Pool::waiting(size, WAIT)
    }

    /// A pool whose requests wait at most `wait` for memory.
    pub fn waiting(size: usize, wait: Duration) -> Arc<Pool> {
        Arc::new(Pool {
            size,
            wait,
            tickets: AtomicU64::new(0),
            state: Mutex::new(State { free: size, waiting: BTreeMap::new() }),
            changed: Notify::new(),
            overdrafts: AtomicUsize::new(0),
        })
    }

    /// A pool for this instance: `MEMORY_POOL` bytes if it is set, otherwise [`POOL_SHARE`] of
    /// the container's limit, less what the language takes besides (`untracked`). Says how its
    /// size was found.
    pub fn for_instance(untracked: usize) -> (Arc<Pool>, String) {
        if let Some(bytes) = std::env::var("MEMORY_POOL").ok().and_then(|bytes| bytes.trim().parse().ok()) {
            return (Pool::new(bytes), "MEMORY_POOL".to_owned());
        }
        let (limit, source) = container_limit().unwrap_or((DEFAULT_LIMIT, "default"));
        let size = (limit / 100 * POOL_SHARE).saturating_sub(untracked);
        (Pool::new(size), format!("{POOL_SHARE}% of {limit} ({source}) less {untracked}"))
    }

    pub fn size(&self) -> usize {
        self.size
    }

    /// What no request holds.
    pub fn free(&self) -> usize {
        self.state().free
    }

    /// How many answers were made beyond the memory reserved for them.
    pub fn overdrafts(&self) -> usize {
        self.overdrafts.load(Relaxed)
    }

    /// How many requests wait for memory.
    pub fn waiting_requests(&self) -> usize {
        self.state().waiting.len()
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn give(&self, bytes: usize) {
        if bytes > 0 {
            self.state().free += bytes;
            self.changed.notify_waiters();
        }
    }
}

/// The container's memory limit: the least of what cgroups (v2, v1) and `/proc/meminfo` say,
/// and which said it.
fn container_limit() -> Option<(usize, &'static str)> {
    let read = |path: &str| std::fs::read_to_string(path).ok();
    let cgroup = |path: &str| read(path).and_then(|text| text.trim().parse::<usize>().ok());
    let meminfo = read("/proc/meminfo").and_then(|text| {
        let line = text.lines().find(|line| line.starts_with("MemTotal:"))?;
        let kib: usize = line.split_whitespace().nth(1)?.parse().ok()?;
        kib.checked_mul(1024)
    });
    [
        (cgroup("/sys/fs/cgroup/memory.max"), "cgroup v2"),
        (cgroup("/sys/fs/cgroup/memory/memory.limit_in_bytes"), "cgroup v1"),
        (meminfo, "meminfo"),
    ]
    .into_iter()
    // cgroup v1 says "no limit" with a number near the largest.
    .filter_map(|(limit, source)| limit.filter(|&limit| limit > 0 && limit < 1 << 50).map(|limit| (limit, source)))
    .min_by_key(|&(limit, _)| limit)
}

/// One request's lease on its instance's pool, given back when it is dropped: once the response
/// has been sent, or the request dropped.
pub struct Budget {
    pool: Arc<Pool>,
    /// Its place in the order requests came in.
    ticket: u64,
    /// When it stops waiting for memory.
    deadline: Instant,
    /// What it has taken from the pool, its reserve included.
    leased: AtomicUsize,
    /// What it has taken from the pool ahead of need ([`Budget::acquire`]), which the kernel's
    /// next leases draw on first.
    reserve: AtomicUsize,
    /// The most it has needed to hold at once, of the leases it wasn't granted.
    wanted: AtomicUsize,
    refused: AtomicBool,
    /// An older request needed what it holds: it is refused.
    turned_away: AtomicBool,
}

impl Budget {
    pub fn new(pool: &Arc<Pool>) -> Arc<Budget> {
        Arc::new(Budget {
            pool: pool.clone(),
            ticket: pool.tickets.fetch_add(1, Relaxed),
            deadline: Instant::now() + pool.wait,
            leased: AtomicUsize::new(0),
            reserve: AtomicUsize::new(0),
            wanted: AtomicUsize::new(0),
            refused: AtomicBool::new(false),
            turned_away: AtomicBool::new(false),
        })
    }

    /// The kernel's handle on it.
    pub fn memory(self: &Arc<Self>) -> Memory {
        Memory::pooled(self.clone())
    }

    /// What it has been granted: what it has taken, less its reserve.
    pub fn leased(&self) -> usize {
        self.leased.load(Relaxed) - self.reserve.load(Relaxed)
    }

    /// Whether the request gave up for want of memory the pool hadn't.
    pub fn refused(&self) -> bool {
        self.refused.load(Relaxed)
    }

    /// Whether an older request turned it away: it isn't to wait or try again.
    pub fn turned_away(&self) -> bool {
        self.turned_away.load(Relaxed)
    }

    /// Only `keep` bytes of what it was granted are still allocated: the rest, and its reserve,
    /// go back to the pool.
    pub fn settle(&self, keep: usize) {
        self.reserve.store(0, Relaxed);
        let leased = self.leased.load(Relaxed);
        if leased > keep {
            self.leased.store(keep, Relaxed);
            self.pool.give(leased - keep);
        }
    }

    /// Moves `bytes` of what it was granted into its reserve, for its next leases to draw on.
    pub fn set_aside(&self, bytes: usize) {
        let granted = self.leased();
        self.reserve.fetch_add(bytes.min(granted), Relaxed);
    }

    /// An answer it had to make beyond what it reserved: counted, for the tests and the log.
    pub fn overdraw(&self) {
        self.pool.overdrafts.fetch_add(1, Relaxed);
    }

    /// Before the request is run again: what to acquire beyond the `held` bytes it still has;
    /// and it is no longer refused. That is twice what it wanted when it was refused, as far as
    /// the pool goes: what it wanted is only as far as it got, so a request that needs much more
    /// is run again a few times, not once for each lease.
    pub fn retry(&self, held: usize) -> usize {
        self.refused.store(false, Relaxed);
        let wanted = self.wanted.swap(0, Relaxed);
        wanted.saturating_mul(2).min(self.pool.size).max(wanted).saturating_sub(held)
    }

    /// Leases `bytes`, waiting for them ([`Budget::acquire`]) if the pool hasn't them now.
    pub async fn take(self: &Arc<Self>, bytes: usize) -> Result<(), Short> {
        match self.grow(bytes) {
            Grant::Granted => return Ok(()),
            Grant::Never => return Err(Short::TooLarge),
            Grant::Busy => {}
        }
        self.acquire(bytes).await?;
        match self.grow(bytes) {
            Grant::Granted => Ok(()),
            Grant::Never => Err(Short::TooLarge),
            Grant::Busy => Err(Short::Busy),
        }
    }

    /// Takes `bytes` more into its reserve, waiting for them, in order, until its deadline.
    /// `Busy` when it was still waiting then or was turned away, `TooLarge` when it would need
    /// more than the pool. Dropping the future leaves the queue.
    pub async fn acquire(self: &Arc<Self>, bytes: usize) -> Result<(), Short> {
        if self.leased().saturating_add(self.reserve.load(Relaxed)).saturating_add(bytes) > self.pool.size {
            return Err(Short::TooLarge);
        }
        let pool = &self.pool;
        let _queued = Queued(self);
        loop {
            let changed = pool.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let mut state = pool.state();
                if self.turned_away() {
                    return Err(Short::Busy);
                }
                if state.may_take(self.ticket, bytes) {
                    state.free -= bytes;
                    state.waiting.remove(&self.ticket);
                    self.leased.fetch_add(bytes, Relaxed);
                    self.reserve.fetch_add(bytes, Relaxed);
                    drop(state);
                    // What it waited for may have kept younger requests waiting.
                    pool.changed.notify_waiters();
                    return Ok(());
                }
                let queued = state.waiting.insert(self.ticket, Arc::downgrade(self)).is_none();
                if state.waiting.first_key_value().is_some_and(|(&oldest, _)| oldest == self.ticket) {
                    self.turn_away_younger(&mut state, bytes);
                } else if queued {
                    // It may hold what an older waiting request is short of: that one looks again.
                    pool.changed.notify_waiters();
                }
            }
            if tokio::time::timeout_at(self.deadline, changed).await.is_err() {
                return Err(Short::Busy);
            }
        }
    }

    /// The oldest waiting request, short of `bytes`: the youngest waiting requests that hold
    /// memory are turned away, as many as it takes for what they hold to make up the
    /// difference.
    fn turn_away_younger(&self, state: &mut State, bytes: usize) {
        let mut short = bytes.saturating_sub(state.free);
        let mut turned = false;
        for waiting in state.waiting.values().rev() {
            if short == 0 {
                break;
            }
            let Some(younger) = waiting.upgrade() else { continue };
            // One that holds nothing would free nothing: it waits its turn.
            let holds = younger.leased.load(Relaxed);
            if younger.ticket == self.ticket || younger.turned_away() || holds == 0 {
                continue;
            }
            younger.turned_away.store(true, Relaxed);
            short = short.saturating_sub(holds);
            turned = true;
        }
        if turned {
            self.pool.changed.notify_waiters();
        }
    }
}

/// A request's place in the queue, given up when it stops waiting.
struct Queued<'a>(&'a Budget);

impl Drop for Queued<'_> {
    fn drop(&mut self) {
        let removed = self.0.pool.state().waiting.remove(&self.0.ticket).is_some();
        if removed {
            self.0.pool.changed.notify_waiters();
        }
    }
}

impl Lease for Budget {
    fn grow(&self, bytes: usize) -> Grant {
        if self.leased().saturating_add(bytes) > self.pool.size {
            return Grant::Never;
        }
        // What it already holds in reserve is its own, turned away or not.
        let reserve = self.reserve.load(Relaxed);
        if reserve >= bytes {
            self.reserve.store(reserve - bytes, Relaxed);
            return Grant::Granted;
        }
        if self.turned_away() {
            return Grant::Busy;
        }
        let more = bytes - reserve;
        let mut state = self.pool.state();
        if !state.may_take(self.ticket, more) {
            self.wanted.fetch_max(self.leased().saturating_add(bytes), Relaxed);
            return Grant::Busy;
        }
        state.free -= more;
        self.reserve.store(0, Relaxed);
        self.leased.fetch_add(more, Relaxed);
        Grant::Granted
    }

    fn refuse(&self) {
        self.refused.store(true, Relaxed);
    }
}

impl Drop for Budget {
    fn drop(&mut self) {
        self.pool.give(self.leased.load(Relaxed));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_budget_gives_back_what_it_leased() {
        let pool = Pool::new(1000);
        let budget = Budget::new(&pool);
        assert_eq!(budget.grow(600), Grant::Granted);
        let other = Budget::new(&pool);
        assert_eq!(other.grow(600), Grant::Busy);
        assert_eq!(other.grow(1001), Grant::Never);
        budget.settle(100);
        assert_eq!(pool.free(), 900);
        assert_eq!(other.grow(600), Grant::Granted);
        drop(budget);
        drop(other);
        assert_eq!(pool.free(), 1000);
    }

    #[tokio::test]
    async fn the_oldest_waiting_request_is_served_first() {
        let pool = Pool::new(1000);
        let holder = Budget::new(&pool);
        assert_eq!(holder.grow(800), Grant::Granted);
        let (older, younger) = (Budget::new(&pool), Budget::new(&pool));
        let waiting = tokio::spawn({
            let older = older.clone();
            async move { older.acquire(500).await }
        });
        while pool.waiting_requests() == 0 {
            tokio::task::yield_now().await;
        }
        // The pool has 200, but the older request waits: the younger queues behind it.
        assert_eq!(younger.grow(100), Grant::Busy);
        holder.settle(0);
        assert_eq!(waiting.await.unwrap(), Ok(()));
        assert_eq!(older.leased(), 0, "acquired memory is held in reserve");
        assert_eq!(older.grow(500), Grant::Granted);
        assert_eq!(younger.grow(100), Grant::Granted);
        assert_eq!(pool.free(), 400);
    }

    #[tokio::test]
    async fn the_oldest_waiting_request_turns_younger_waiting_ones_away() {
        let pool = Pool::new(1000);
        let (older, younger) = (Budget::new(&pool), Budget::new(&pool));
        assert_eq!(older.grow(400), Grant::Granted);
        assert_eq!(younger.grow(400), Grant::Granted);
        let young = tokio::spawn({
            let younger = younger.clone();
            async move { younger.acquire(400).await }
        });
        while pool.waiting_requests() == 0 {
            tokio::task::yield_now().await;
        }
        let old = tokio::spawn({
            let older = older.clone();
            async move { older.acquire(400).await }
        });
        assert_eq!(young.await.unwrap(), Err(Short::Busy));
        assert!(younger.turned_away());
        drop(younger);
        assert_eq!(old.await.unwrap(), Ok(()));
        assert_eq!(pool.waiting_requests(), 0);
    }

    #[tokio::test]
    async fn a_younger_request_that_starts_waiting_while_holding_memory_is_turned_away() {
        let pool = Pool::waiting(1000, Duration::from_secs(30));
        let (older, younger) = (Budget::new(&pool), Budget::new(&pool));
        assert_eq!(older.grow(400), Grant::Granted);
        assert_eq!(younger.grow(400), Grant::Granted);
        let old = tokio::spawn({
            let older = older.clone();
            async move { older.acquire(400).await }
        });
        while pool.waiting_requests() == 0 {
            tokio::task::yield_now().await;
        }
        let start = Instant::now();
        assert_eq!(younger.acquire(100).await, Err(Short::Busy));
        assert!(start.elapsed() < Duration::from_secs(1), "turned away at once, not at its deadline");
        drop(younger);
        assert_eq!(old.await.unwrap(), Ok(()));
    }

    #[tokio::test]
    async fn a_request_waits_no_longer_than_its_deadline_and_leaves_the_queue() {
        let pool = Pool::waiting(1000, Duration::from_millis(50));
        let holder = Budget::new(&pool);
        assert_eq!(holder.grow(1000), Grant::Granted);
        let waiter = Budget::new(&pool);
        assert_eq!(waiter.acquire(10).await, Err(Short::Busy));
        assert_eq!(pool.waiting_requests(), 0);
        assert_eq!(waiter.acquire(1001).await, Err(Short::TooLarge));
        // A waiting request dropped leaves the queue.
        let other = Budget::new(&pool);
        let task = tokio::spawn({
            let other = other.clone();
            async move { other.acquire(10).await }
        });
        while pool.waiting_requests() == 0 {
            tokio::task::yield_now().await;
        }
        task.abort();
        let _ = task.await;
        assert_eq!(pool.waiting_requests(), 0);
    }
}
