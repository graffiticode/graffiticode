// SPDX-License-Identifier: MIT

//! Memory a request takes from the instance that serves it, before it is allocated.
//!
//! Each limit the kernel keeps (a request's room, an evaluation's) bounds one request. A server
//! that runs many at once also bounds them together: it gives each request a [`Memory`] that
//! leases from one pool sized to the instance, and the kernel asks it for more as its counters
//! grow, in steps of [`STEP`]. Once leased, memory stays with the request until it is done; the
//! server takes it back. Without a pool ([`Memory::default`]) every lease is granted, and only
//! the per-request limits apply.

use std::cell::Cell;
use std::sync::Arc;

/// What a lease asks of the pool at least, so that a request asks it seldom.
pub const STEP: usize = 256 * 1024;

/// What a compile reserves, before it first acts, for the answer that reports what it did when
/// its data can't be sent: the envelope, its error and its text.
pub const ACT_ANSWER_ROOM: usize = 96 * 1024;
/// What it reserves besides for each record of an act in that answer (a write's effect, a
/// command's occurrence id), its JSON and its text, before the act.
pub const ACT_ROOM: usize = 16 * 1024;
/// The most of an account of an act that is kept when the pool hasn't the room for it, in all
/// its texts ([`crate::Diagnostic::bound`]): cut to this, one per act, it fits in the room
/// reserved for the act ([`ACT_ROOM`]), and so in the answer made from it.
pub const ACT_NOTE: usize = 2 * 1024;

/// The answer to a request for more memory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grant {
    Granted,
    /// Not now: other requests hold it. The request is refused, to be retried.
    Busy,
    /// Never: the request would need more than the whole pool.
    Never,
}

/// A request's lease on its instance's pool.
pub trait Lease: Send + Sync {
    /// Takes `bytes` more for the request.
    fn grow(&self, bytes: usize) -> Grant;

    /// The request gave up for want of what the pool hadn't ([`Grant::Busy`]): it is refused,
    /// to be retried. A request that does without what it wasn't granted doesn't call this.
    fn refuse(&self);
}

/// The memory a request may lease: from its instance's pool, or, by default, without one.
#[derive(Clone, Default)]
pub struct Memory(Option<Arc<dyn Lease>>);

impl Memory {
    pub fn pooled(lease: Arc<dyn Lease>) -> Self {
        Memory(Some(lease))
    }

    /// Takes `bytes` more for the request.
    pub fn grow(&self, bytes: usize) -> Grant {
        match &self.0 {
            None => Grant::Granted,
            Some(lease) => lease.grow(bytes),
        }
    }

    /// See [`Lease::refuse`].
    pub fn refuse(&self) {
        if let Some(lease) = &self.0 {
            lease.refuse();
        }
    }
}

impl std::fmt::Debug for Memory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(if self.0.is_some() { "Memory(pooled)" } else { "Memory(unpooled)" })
    }
}

/// Why an [`Allowance`] couldn't give what was asked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Short {
    /// Past the allowance's limit, or more than the pool has at all.
    TooLarge,
    /// The pool hasn't it now.
    Busy,
}

/// Room for one part of a request, up to `limit` bytes, leased as it is taken.
pub struct Allowance {
    memory: Memory,
    /// Leased and not taken.
    left: Cell<usize>,
    /// Under the limit and not leased yet.
    unleased: Cell<usize>,
    leased: Cell<usize>,
    short: Cell<Option<Short>>,
}

impl Allowance {
    pub fn new(memory: &Memory, limit: usize) -> Self {
        Allowance {
            memory: memory.clone(),
            left: Cell::new(0),
            unleased: Cell::new(limit),
            leased: Cell::new(0),
            short: Cell::new(None),
        }
    }

    /// Takes `bytes`, of which there must be `spare` besides, leasing what isn't leased yet.
    pub fn take(&self, bytes: usize, spare: usize) -> Result<(), Short> {
        let needs = bytes.saturating_add(spare);
        if self.left.get() < needs {
            let more = needs - self.left.get();
            if more > self.unleased.get() {
                return self.fail(Short::TooLarge);
            }
            let ask = more.max(STEP).min(self.unleased.get());
            match self.memory.grow(ask) {
                Grant::Granted => {}
                Grant::Busy => return self.fail(Short::Busy),
                Grant::Never => return self.fail(Short::TooLarge),
            }
            self.left.set(self.left.get() + ask);
            self.unleased.set(self.unleased.get() - ask);
            self.leased.set(self.leased.get() + ask);
        }
        self.left.set(self.left.get() - bytes);
        Ok(())
    }

    /// Gives back `bytes` taken and freed since, to be taken again.
    pub fn give(&self, bytes: usize) {
        self.left.set(self.left.get().saturating_add(bytes));
    }

    /// What it has leased so far.
    pub fn leased(&self) -> usize {
        self.leased.get()
    }

    /// Why the last take failed, if one did.
    pub fn short(&self) -> Option<Short> {
        self.short.get()
    }

    fn fail(&self, short: Short) -> Result<(), Short> {
        if short == Short::Busy {
            self.memory.refuse();
        }
        self.short.set(Some(short));
        Err(short)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct Fixed(Mutex<usize>);

    impl Lease for Fixed {
        fn grow(&self, bytes: usize) -> Grant {
            let mut free = self.0.lock().unwrap();
            if bytes > *free {
                return Grant::Busy;
            }
            *free -= bytes;
            Grant::Granted
        }

        fn refuse(&self) {}
    }

    #[test]
    fn an_allowance_leases_in_steps_up_to_its_limit() {
        let pool = Arc::new(Fixed(Mutex::new(10 * STEP)));
        let memory = Memory::pooled(pool.clone());
        let allowance = Allowance::new(&memory, 3 * STEP);
        allowance.take(10, 0).unwrap();
        assert_eq!(allowance.leased(), STEP);
        allowance.take(STEP, 0).unwrap();
        assert_eq!(allowance.leased(), 2 * STEP);
        assert_eq!(allowance.take(2 * STEP, 0), Err(Short::TooLarge));
        assert_eq!(*pool.0.lock().unwrap(), 8 * STEP);
    }

    #[test]
    fn an_allowance_is_short_when_the_pool_is() {
        let memory = Memory::pooled(Arc::new(Fixed(Mutex::new(STEP))));
        let allowance = Allowance::new(&memory, 4 * STEP);
        allowance.take(STEP, 0).unwrap();
        assert_eq!(allowance.take(1, 0), Err(Short::Busy));
        assert_eq!(allowance.short(), Some(Short::Busy));
    }

    #[test]
    fn without_a_pool_only_the_limit_applies() {
        let allowance = Allowance::new(&Memory::default(), 100);
        allowance.take(60, 40).unwrap();
        assert_eq!(allowance.take(41, 0), Err(Short::TooLarge));
        allowance.give(60);
        allowance.take(100, 0).unwrap();
    }
}
