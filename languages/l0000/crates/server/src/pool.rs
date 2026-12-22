// SPDX-License-Identifier: MIT

//! The memory an instance's requests share.
//!
//! Each request leases what it is about to allocate from one [`Pool`] (its [`Budget`], which the
//! kernel grows through [`graffiticode_l0000::memory::Memory`]) and holds it until its response
//! has been sent or the request is dropped. A request that can't lease what it needs is refused
//! with 503 and `Retry-After`, before it allocates, so the instance never runs out of memory
//! however many requests it is given. Cloud Run doesn't send a refused request elsewhere, and
//! doesn't scale on memory: the caller retries.
//!
//! The pool is a share of the container's memory limit ([`POOL_SHARE`]); the rest is for what
//! isn't counted: the process, its buffers, the allocator's slack, and what the language runs
//! beside it ([`graffiticode_l0000::Dialect::untracked_memory`], L0013's Chromium).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};

use graffiticode_l0000::memory::{Grant, Lease, Memory};

/// The share of the container's memory limit the pool takes, in hundredths.
pub const POOL_SHARE: usize = 75;
/// The container's memory limit, when none can be read (Cloud Run's least that runs a language).
const DEFAULT_LIMIT: usize = 512 * 1024 * 1024;

pub struct Pool {
    size: usize,
    free: AtomicUsize,
}

impl Pool {
    pub fn new(size: usize) -> Arc<Pool> {
        Arc::new(Pool { size, free: AtomicUsize::new(size) })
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
        self.free.load(Relaxed)
    }

    fn take(&self, bytes: usize) -> bool {
        let mut free = self.free.load(Relaxed);
        loop {
            let Some(left) = free.checked_sub(bytes) else { return false };
            match self.free.compare_exchange_weak(free, left, Relaxed, Relaxed) {
                Ok(_) => return true,
                Err(now) => free = now,
            }
        }
    }

    fn give(&self, bytes: usize) {
        self.free.fetch_add(bytes, Relaxed);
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
    leased: AtomicUsize,
    refused: AtomicBool,
}

impl Budget {
    pub fn new(pool: &Arc<Pool>) -> Arc<Budget> {
        Arc::new(Budget { pool: pool.clone(), leased: AtomicUsize::new(0), refused: AtomicBool::new(false) })
    }

    /// The kernel's handle on it.
    pub fn memory(self: &Arc<Self>) -> Memory {
        Memory::pooled(self.clone())
    }

    pub fn leased(&self) -> usize {
        self.leased.load(Relaxed)
    }

    /// Whether the request gave up for want of memory the pool hadn't.
    pub fn refused(&self) -> bool {
        self.refused.load(Relaxed)
    }

    /// Only `keep` bytes of what it leased are still allocated: the rest goes back to the pool.
    pub fn settle(&self, keep: usize) {
        let leased = self.leased.load(Relaxed);
        if leased > keep {
            self.leased.store(keep, Relaxed);
            self.pool.give(leased - keep);
        }
    }
}

impl Lease for Budget {
    fn grow(&self, bytes: usize) -> Grant {
        let leased = self.leased.load(Relaxed);
        if leased.saturating_add(bytes) > self.pool.size {
            return Grant::Never;
        }
        if !self.pool.take(bytes) {
            return Grant::Busy;
        }
        self.leased.fetch_add(bytes, Relaxed);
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
}
