// SPDX-License-Identifier: MIT

//! What a piece of code allocates, measured by the allocator, for this thread only (tests run
//! side by side).

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

// Signed: memory one thread allocates may be freed on another.
thread_local! {
    static NOW: Cell<isize> = const { Cell::new(0) };
    static PEAK: Cell<isize> = const { Cell::new(0) };
}

fn grew(bytes: usize) {
    // Not while the thread is ending.
    let _ = NOW.try_with(|now| {
        now.set(now.get().wrapping_add(bytes as isize));
        let _ = PEAK.try_with(|peak| peak.set(peak.get().max(now.get())));
    });
}

fn shrank(bytes: usize) {
    let _ = NOW.try_with(|now| now.set(now.get().wrapping_sub(bytes as isize)));
}

struct Counting;

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        grew(layout.size());
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        shrank(layout.size());
        unsafe { System.dealloc(at, layout) }
    }

    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        // Both may exist while one is copied to the other.
        grew(size);
        shrank(layout.size());
        unsafe { System.realloc(at, layout, size) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// What `work` gives, and the most it had allocated at once on this thread (what it gives
/// included, if it is still there at the end).
pub(crate) fn peak<T>(work: impl FnOnce() -> T) -> (T, usize) {
    let start = NOW.with(Cell::get);
    PEAK.with(|peak| peak.set(start));
    let out = work();
    (out, PEAK.with(Cell::get).wrapping_sub(start).max(0) as usize)
}

#[test]
fn the_count_counts() {
    let ((), peak) = peak(|| drop(vec![1_u8; 100_000]));
    assert!(peak >= 100_000);
}
