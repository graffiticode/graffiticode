// SPDX-License-Identifier: MIT

//! L0187's check amends the kernel's findings within their lease. (From the review of c90b7f23.)

use graffiticode_l0000::{
    Ast, Diagnostic, Dialect, Findings,
    memory::{Grant, Lease, Memory},
};
use graffiticode_l0187::L0187;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering::Relaxed},
};

#[derive(Default)]
struct Account(AtomicUsize);
impl Lease for Account {
    fn grow(&self, bytes: usize) -> Grant {
        self.0.fetch_add(bytes, Relaxed);
        Grant::Granted
    }
    fn refuse(&self) {}
}

/// 990 long "too few arguments" errors, each amended with how a description ends: what they
/// take after is all leased.
#[test]
fn amended_findings_fit_their_lease() {
    let lease = Arc::new(Account::default());
    let mut findings = Findings::new(&Memory::pooled(lease.clone()));
    let ast = Ast::from_json(&serde_json::json!({"1":{"tag":"STR","elts":[""]},"root":1})).unwrap();
    let msg = format!("Too few arguments for TEXT.{}", " ".repeat(9500));
    for _ in 0..990 {
        assert!(Diagnostic::new(msg.clone()).report_to(&mut findings));
    }
    let before: usize = findings.iter().map(Diagnostic::weight).sum();
    L0187.check(&ast, &mut findings);
    let after: usize = findings.iter().map(Diagnostic::weight).sum();
    let charged = lease.0.load(Relaxed);
    eprintln!("before={before} after={after} charged={charged}");
    assert!(after <= charged);
}
