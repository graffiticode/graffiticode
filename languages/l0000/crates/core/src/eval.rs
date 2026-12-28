// SPDX-License-Identifier: MIT

//! Evaluation: a program's AST, its upstream data and its config in, a [`Value`] out.
//!
//! Errors do not stop evaluation. Each is recorded and a neutral value stands in for the failed
//! operation, so one compile reports every problem it can find; a compile with any error has no
//! result.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering::Relaxed};

use serde_json::Value as Json;

use crate::ast::{Ast, Node, NodeId, Op};
use crate::dialect::Dialect;
use crate::error::{Diagnostic, MAX_DIAGNOSTICS};
use crate::exec::ExecContext;
use crate::format::format_number;
use crate::memory::{Allowance, Grant, Memory, STEP, Short};
use crate::number::{BinaryOp, Decimal, Number};
use crate::read::{ReadError, read_json};
use crate::schema::{LanguageSchema, SchemaSource};
use crate::secret::Keyring;
use crate::value::{CELL, ENTRY, Key, Lambda, Record, Value};

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// How deeply expressions may nest. The parser inlines every `let` and every applied function,
/// and a template is a chain of `concat`s as long as it has interpolations, so real programs
/// nest far deeper than they read. The limit exists to stop an AST that refers to itself.
const MAX_DEPTH: usize = 10_000;
/// Evaluation recurses through the AST; when less than this much stack is left, it continues
/// on a fresh segment.
/// The zone also has to hold a recursion over one value (a clone, a comparison, a drop), which
/// [`MAX_VALUE_DEPTH`] bounds.
const STACK_RED_ZONE: usize = 1024 * 1024;
const STACK_SEGMENT: usize = 4 * 1024 * 1024;

/// The evaluation of one node. Each node gets its own heap-allocated future, and polling it
/// grows the stack on demand, so nesting depth is bounded by [`MAX_DEPTH`] rather than by the
/// thread's stack.
pub struct Eval<'a>(BoxFuture<'a, Value>);

impl Future for Eval<'_> {
    type Output = Value;

    fn poll(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Value> {
        stacker::maybe_grow(STACK_RED_ZONE, STACK_SEGMENT, || self.0.as_mut().poll(cx))
    }
}
/// The most elements `range` will produce.
const MAX_RANGE: usize = 1_000_000;
/// How deeply lists and records may nest. A value is cloned, compared, printed and dropped by
/// recursion, and JSON nested more than 128 deep can't be read back by the next stage at all.
const MAX_VALUE_DEPTH: usize = 512;
/// The work one evaluation may do. A node costs [`NODE_WORK`] and each value it yields costs one
/// more per [`WORK_BYTES`] of its weight. A program is small text that can describe any amount
/// of work (nodes may be shared, and loops nest), so the program's size bounds nothing.
const MAX_WORK: u64 = 400_000_000;
const NODE_WORK: u64 = 8;
const TOO_MUCH_MEMORY: &str = "The program's values take too much memory.";
/// The instance hasn't the memory for this evaluation now. The server refuses the request, to be
/// retried, and this is never its answer.
const BUSY: &str = "The language server is busy.";
const TOO_MUCH_WORK: &str = "The program takes too much work to compile.";
const WORK_BYTES: usize = 64;
/// The most memory the values of one evaluation may take at a time, approximately
/// ([`Value::weigh`](crate::Value)). An operation finds room for what it is about to allocate
/// before allocating it, and its operands still count while it does, so this bounds the peak and
/// not only what is left at the end. The program, its input and the answer's JSON are besides.
/// What is held is leased from the request's [`Memory`] before it is.
const MAX_HELD: usize = 128 * 1024 * 1024;
/// What one binding takes in a scope, with the room the scope's list may have grown by.
const BINDING: usize = 2 * size_of::<(String, Value)>();
/// Evaluation gives other requests on its thread a turn after this much work. It takes many
/// turns before the runtime looks for new connections, so each is short (about a millisecond).
const YIELD_WORK: u64 = 50_000;

/// The most of it one pattern match may do, since a match is done in one turn.
const MAX_MATCH_WORK: usize = 20_000_000;

/// Pending once, so the executor can run something else.
struct Yield(bool);

impl Future for Yield {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<()> {
        if std::mem::replace(&mut self.0, true) {
            return std::task::Poll::Ready(());
        }
        cx.waker().wake_by_ref();
        std::task::Poll::Pending
    }
}

pub struct Evaluator<'e> {
    ast: &'e Ast,
    /// The program as the request carried it, before [`Dialect::normalize`].
    program: &'e Json,
    dialect: &'e dyn Dialect,
    schemas: &'e dyn SchemaSource,
    keyring: &'e Keyring,
    data: &'e Value,
    config: &'e Value,
    exec: &'e mut ExecContext,
    /// Bindings made by function application and `case`, innermost last.
    scopes: Vec<Vec<(String, Value)>>,
    /// `set-var` / `get-var`.
    vars: HashMap<String, Value>,
    /// The weight of `vars`.
    vars_held: usize,
    /// Arguments on their way to the function being applied. See [`Evaluator::apply`].
    args: Option<Vec<Value>>,
    errors: Vec<Diagnostic>,
    /// The weight of `errors`, held until the evaluation is done.
    errors_held: usize,
    /// Accounts of acts kept without the room for them ([`Self::report_diagnostic`]).
    notes: usize,
    /// Every error met, including those past [`MAX_DIAGNOSTICS`] that `errors` doesn't keep.
    error_count: usize,
    depth: usize,
    /// The work done so far, of [`MAX_WORK`].
    work: u64,
    next_yield: u64,
    /// The weight of the values that nodes still being evaluated may hold: what each finished
    /// child yielded, until its parent finishes in turn.
    held: usize,
    /// Set once a limit is passed. Nothing is evaluated from then on.
    halted: bool,
    /// The request's memory, and how much of it this evaluation has leased: what it has held at
    /// most, and so may hold again without asking.
    memory: Memory,
    leased: AtomicUsize,
    /// Why the last lease that wasn't granted wasn't ([`Grant`] as a number: the evaluator is
    /// shared across awaits, so these are atomic, though only one task uses them).
    refusal: AtomicU8,
}

pub(crate) struct Context<'e> {
    pub ast: &'e Ast,
    pub program: &'e Json,
    pub dialect: &'e dyn Dialect,
    pub schemas: &'e dyn SchemaSource,
    pub keyring: &'e Keyring,
    pub data: &'e Value,
    pub config: &'e Value,
    pub exec: &'e mut ExecContext,
}

impl<'e> Evaluator<'e> {
    pub(crate) fn new(cx: Context<'e>) -> Self {
        let memory = cx.exec.memory().clone();
        Self {
            ast: cx.ast,
            program: cx.program,
            dialect: cx.dialect,
            schemas: cx.schemas,
            keyring: cx.keyring,
            data: cx.data,
            config: cx.config,
            exec: cx.exec,
            scopes: Vec::new(),
            vars: HashMap::new(),
            args: None,
            vars_held: 0,
            errors: Vec::new(),
            errors_held: 0,
            notes: 0,
            error_count: 0,
            depth: 0,
            work: 0,
            next_yield: YIELD_WORK,
            held: 0,
            halted: false,
            memory,
            leased: AtomicUsize::new(0),
            refusal: AtomicU8::new(Grant::Granted as u8),
        }
    }

    pub(crate) async fn run(mut self) -> Result<Value, Vec<Diagnostic>> {
        let value = self.eval(self.ast.root()).await;
        if self.error_count == 0 { Ok(value) } else { Err(self.errors) }
    }

    pub fn ast(&self) -> &'e Ast {
        self.ast
    }

    /// The stored program this run evaluates, exactly as the request carried it (a compile's
    /// `code`, a plan model's program, or the code a value model is built from), before
    /// [`Dialect::normalize`]. A dialect may derive a key from it (L0182's preservation
    /// lookup); the kernel itself never reads it.
    pub fn program(&self) -> &'e Json {
        self.program
    }

    /// The upstream value this task was chained onto (what `data` reads).
    pub fn data(&self) -> &'e Value {
        self.data
    }

    /// The instance state this run presents, if any (docs/form-state-and-instances.md §3.5):
    /// set only for an interpretation of an instance's head stage. A dialect that declares
    /// changes overlays it; every other dialect ignores it.
    pub fn state(&self) -> Option<&serde_json::Value> {
        self.exec.instance_state()
    }

    pub fn config(&self) -> &'e Value {
        self.config
    }

    /// This invocation's authorization context.
    pub fn exec(&mut self) -> &mut ExecContext {
        self.exec
    }

    /// How many errors this compile has reported so far. A dialect that must not build on a
    /// failed argument compares it before and after evaluating its arguments, so it rises for
    /// every argument that wasn't evaluated, whether or not its diagnostic was kept.
    pub fn error_count(&self) -> usize {
        self.error_count
    }

    /// The value `set-var` last gave `name`.
    pub fn var(&self, name: &str) -> Option<&Value> {
        self.vars.get(name)
    }

    /// Records a compile error at a node. Evaluation continues.
    pub fn report(&mut self, at: NodeId, message: impl Into<String>) {
        self.error_count += 1;
        // Once halted, the limit is the last thing said: what follows is only its consequence.
        if self.halted {
            return;
        }
        let mut diagnostic = Diagnostic::at(message, self.ast.span(at));
        diagnostic.trim();
        // Kept until the evaluation is done, so held as its values are: leased before it is kept.
        let weight = diagnostic.weight().saturating_add(size_of::<Diagnostic>());
        if !self.spare(weight) {
            drop(diagnostic);
            self.refused(at);
            return;
        }
        self.errors_held += weight;
        self.errors.push(diagnostic);
        if self.errors.len() >= MAX_DIAGNOSTICS {
            self.halt(at, "The program has too many errors to report the rest.");
        }
    }

    /// Records a compile error that carries structured fields (a refusal's code and category,
    /// the function and step that failed). Evaluation continues. Leased as [`Self::report`]'s,
    /// and kept after a halt too: it may be the only account of an effect that was under way. So
    /// once the compile has acted, one per act is kept without the room for it, cut to
    /// [`crate::memory::ACT_NOTE`]: the room reserved for the act holds it.
    pub fn report_diagnostic(&mut self, mut diagnostic: Diagnostic) {
        self.error_count += 1;
        if self.errors.len() >= 2 * MAX_DIAGNOSTICS {
            return;
        }
        diagnostic.trim();
        let weight = diagnostic.weight().saturating_add(size_of::<Diagnostic>());
        if self.spare(weight) {
            self.errors_held += weight;
            self.errors.push(diagnostic);
        } else if self.notes < self.exec.acts_reserved() {
            self.notes += 1;
            diagnostic.bound(crate::memory::ACT_NOTE);
            self.errors.push(diagnostic);
        } else {
            drop(diagnostic);
            let root = self.ast.root();
            self.refused(root);
        }
    }

    /// Stops evaluation at a limit.
    fn halt(&mut self, at: NodeId, message: &str) {
        self.error_count += 1;
        if !self.halted {
            self.halted = true;
            self.errors.push(Diagnostic::at(message, self.ast.span(at)));
        }
    }

    /// Counts work against the budget, before doing it. False once there is none left.
    fn charge(&mut self, at: NodeId, work: usize) -> bool {
        self.work = self.work.saturating_add(work as u64);
        if self.work > MAX_WORK {
            self.halt(at, TOO_MUCH_WORK);
        }
        !self.halted
    }

    /// Whether this much more can be held. Halts if not.
    fn room(&mut self, at: NodeId, bytes: usize) -> bool {
        if !self.spare(bytes) {
            self.refused(at);
        }
        !self.halted
    }

    /// Halts for the lease that wasn't granted: a request the pool hasn't the memory for now
    /// gives up and is refused, to be retried.
    fn refused(&mut self, at: NodeId) {
        if self.refusal.load(Relaxed) == Grant::Busy as u8 {
            self.memory.refuse();
            self.halt(at, BUSY);
        } else {
            self.halt(at, TOO_MUCH_MEMORY);
        }
    }

    /// Finds room for something an operation is about to keep, until the node it belongs to is
    /// done. Halts if there is none.
    fn hold(&mut self, at: NodeId, bytes: usize) -> bool {
        let room = self.room(at, bytes);
        if room {
            self.held += bytes;
        }
        room
    }

    /// A value evaluated since `held` was `before` has gone into a place already held, of `place`
    /// bytes, so that much of it isn't held twice.
    fn placed(&mut self, before: usize, place: usize) {
        self.held = before + self.held.saturating_sub(before).saturating_sub(place);
    }

    /// Whether there is this much room: under the limit, and leased. Something that can be done
    /// without is, when there isn't.
    fn spare(&self, bytes: usize) -> bool {
        let level = self.held.saturating_add(self.vars_held).saturating_add(self.errors_held).saturating_add(bytes);
        let leased = self.leased.load(Relaxed);
        let grant = if level > MAX_HELD {
            Grant::Never
        } else if level <= leased {
            Grant::Granted
        } else {
            let ask = (level - leased).max(STEP).min(MAX_HELD - leased);
            let grant = self.memory.grow(ask);
            if grant == Grant::Granted {
                self.leased.store(leased + ask, Relaxed);
            }
            grant
        };
        self.refusal.store(grant as u8, Relaxed);
        grant == Grant::Granted
    }

    /// What an allowance leased goes to this evaluation's lease: it holds what was read into it.
    fn adopt(&self, allowance: &Allowance) {
        self.leased.fetch_add(allowance.leased(), Relaxed);
    }

    /// Whether there is room for a copy of a value.
    fn fits(&self, value: &Value) -> bool {
        match value.weigh(usize::MAX) {
            Some(bytes) => self.spare(bytes),
            None => {
                self.refusal.store(Grant::Never as u8, Relaxed);
                false
            }
        }
    }

    /// A copy that was made if it fitted; halts if it didn't.
    fn copied(&mut self, at: NodeId, copy: Option<Value>) -> Value {
        copy.unwrap_or_else(|| {
            self.refused(at);
            Value::Undefined
        })
    }

    /// A copy of a value, if there is room for one.
    fn copy(&mut self, at: NodeId, value: &Value) -> Value {
        let copy = self.fits(value).then(|| value.clone());
        self.copied(at, copy)
    }

    /// A copy of some text, if there is room for one.
    fn text(&mut self, at: NodeId, text: &str) -> String {
        if self.room(at, text.len()) { text.to_owned() } else { String::new() }
    }

    /// `value.display()`, if there is room for it.
    fn display(&mut self, at: NodeId, value: &Value) -> String {
        let len = value.display_len(false);
        if self.charge(at, len / WORK_BYTES) && self.room(at, len) {
            value.display_sized(false, len)
        } else {
            String::new()
        }
    }

    /// The key a value denotes ([`Key::of`]).
    fn key(&mut self, at: NodeId, value: Value) -> Key {
        match value {
            Value::Tag(name) => Key::Tag(name),
            Value::Str(s) => Key::Str(s),
            Value::Num(n) => Key::num(n),
            other => Key::Tag(self.display(at, &other)),
        }
    }

    /// The member of a container a key selects, if there is room for a copy: `Undefined` if there is
    /// no such member, `None` if the container is neither a record nor a list.
    fn select(&mut self, at: NodeId, container: &Value, key: Value) -> Option<Value> {
        let index = match (container, &key) {
            (Value::List(_), Value::Num(Number::Float(n))) if n.fract() == 0.0 && *n >= 0.0 => Some(*n as usize),
            _ => None,
        };
        let found = match container {
            Value::Record(record) => {
                let key = self.key(at, key);
                record.get(&key)
            }
            Value::List(items) => index.and_then(|index| items.get(index)),
            _ => return None,
        };
        Some(found.map_or(Value::Undefined, |found| self.copy(at, found)))
    }

    /// Gives other requests a turn, if it is time to.
    async fn breathe(&mut self) {
        if self.work >= self.next_yield {
            // Resuming goes back through every node being evaluated, so the deeper, the rarer.
            self.next_yield = self.work + YIELD_WORK + 100 * self.depth as u64;
            Yield(false).await;
        }
    }

    /// The values of a list's elements, or of a function's operands.
    async fn values(&mut self, at: NodeId, elts: &[NodeId]) -> Vec<Value> {
        if !self.hold(at, elts.len() * CELL) {
            return Vec::new();
        }
        let mut items = Vec::with_capacity(elts.len());
        for &elt in elts {
            if self.halted {
                break;
            }
            let before = self.held;
            items.push(self.eval(elt).await);
            self.placed(before, CELL);
        }
        items
    }

    /// Accepts the value a node yields, or halts and drops it.
    fn accept(&mut self, at: NodeId, value: Value) -> Value {
        let Some(bytes) = value.weigh(MAX_VALUE_DEPTH) else {
            self.halt(at, "The program's values are nested too deeply.");
            return Value::Undefined;
        };
        if !self.charge(at, bytes / WORK_BYTES) || !self.room(at, bytes) {
            return Value::Undefined;
        }
        self.held += bytes;
        value
    }

    /// Evaluates a node.
    pub fn eval(&mut self, id: NodeId) -> Eval<'_> {
        Eval(Box::pin(async move {
            let ast = self.ast;
            // Pending arguments belong to this node alone. Taking them here keeps them from
            // reaching any subexpression `kernel` does not deliberately forward them to.
            let args = self.args.take();
            let Some(node) = ast.get(id) else {
                self.report(id, format!("1001: Node ID {id} not found in pool."));
                return Value::Undefined;
            };
            if self.depth == MAX_DEPTH {
                self.report(id, "Expressions are nested too deeply.");
                return Value::Undefined;
            }
            if self.halted || !self.charge(id, NODE_WORK as usize) {
                self.error_count += 1;
                return Value::Undefined;
            }
            self.breathe().await;
            let held = self.held;
            self.depth += 1;
            let offered = match node {
                Node::Form { op, elts } if matches!(op, Op::Dialect(_)) || self.dialect.overrides(op) => {
                    let dialect = self.dialect;
                    dialect.eval(self, id, op, elts).await
                }
                _ => None,
            };
            let value = match offered {
                Some(value) => value,
                None => self.kernel(id, node, args).await,
            };
            self.depth -= 1;
            // Its children's values are gone, or part of its own.
            self.held = held;
            self.accept(id, value)
        }))
    }

    /// Evaluates a node with L0000's meaning, bypassing the dialect for this node only. A
    /// dialect that overrides a kernel operator uses it to wrap the base behavior.
    pub fn eval_kernel(&mut self, id: NodeId) -> Eval<'_> {
        Eval(Box::pin(async move {
            let ast = self.ast;
            let args = self.args.take();
            match ast.get(id) {
                Some(node) => self.kernel(id, node, args).await,
                None => {
                    self.report(id, format!("1001: Node ID {id} not found in pool."));
                    Value::Undefined
                }
            }
        }))
    }

    /// Evaluates the `index`th element of the node `at`, reporting an error if it has none.
    pub async fn eval_arg(&mut self, at: NodeId, elts: &[NodeId], index: usize) -> Value {
        match self.elt(at, elts, index) {
            Some(elt) => self.eval(elt).await,
            None => Value::Undefined,
        }
    }

    /// Applies the function written at `function` to `args`.
    ///
    /// Functions are not values that carry a body: one is applied by evaluating its node with
    /// arguments pending. A `LAMBDA` consumes them, parentheses and sequences pass them on to
    /// the expression that yields their value, and anything else ignores them.
    pub async fn apply(&mut self, function: NodeId, args: Vec<Value>) -> Value {
        self.args = Some(args);
        let value = self.eval(function).await;
        self.args = None;
        value
    }

    fn elt(&mut self, at: NodeId, elts: &[NodeId], index: usize) -> Option<NodeId> {
        let elt = elts.get(index).copied();
        if elt.is_none() {
            let tag = match self.ast.get(at) {
                Some(Node::Form { op, .. }) => op.tag(),
                _ => "node",
            };
            self.report(at, format!("{tag} is missing argument {}.", index + 1));
        }
        elt
    }

    /// A copy of the value bound to `name`, innermost first.
    fn lookup(&mut self, at: NodeId, name: &str) -> Option<Value> {
        let mut passed = 0;
        let bindings = self.scopes.iter().rev().flat_map(|scope| scope.iter().rev());
        let found = bindings.inspect(|_| passed += 1).find(|(bound, _)| bound == name);
        let copy = found.map(|(_, value)| self.fits(value).then(|| value.clone()));
        self.charge(at, passed);
        copy.map(|copy| self.copied(at, copy))
    }

    /// Forgets what evaluating the last operand held, but for the value it yielded: `before` is
    /// `held` as it was then, and `keep` what is held besides that value. A loop that replaces
    /// its value each time around calls this, so it isn't charged for the ones it let go.
    fn replaced(&mut self, before: usize, keep: usize) {
        self.held = keep + self.held.saturating_sub(before);
    }

    async fn kernel(&mut self, id: NodeId, node: &'e Node, args: Option<Vec<Value>>) -> Value {
        let (op, elts) = match node {
            Node::Num(n) => return Value::Num(n.clone()),
            Node::Str(s) => return Value::Str(self.text(id, s)),
            Node::Bool(b) => return Value::Bool(*b),
            Node::Tag(name) => return Value::Tag(self.text(id, name)),
            Node::Null => return Value::Null,
            // A name nothing binds stands for itself.
            Node::Ident(name) => {
                return match self.lookup(id, name) {
                    Some(value) => value,
                    None => Value::Str(self.text(id, name)),
                };
            }
            Node::Form { op, elts } => (op, elts.as_slice()),
        };
        match op {
            Op::Prog => self.eval_arg(id, elts, 0).await,
            Op::Exprs => self.sequence(id, elts, args).await,
            // Parens only group.
            Op::Paren => {
                self.args = args;
                self.eval_arg(id, elts, 0).await
            }
            Op::List => Value::List(self.values(id, elts).await),
            Op::Record => self.record(id, elts).await,
            Op::Lambda => self.lambda(id, elts, args).await,
            Op::Apply => {
                let args = match self.eval_arg(id, elts, 1).await {
                    Value::List(args) => args,
                    arg => vec![arg],
                };
                match self.elt(id, elts, 0) {
                    Some(function) => self.apply(function, args).await,
                    None => Value::Undefined,
                }
            }
            Op::Map | Op::Filter => self.map_or_filter(id, op, elts).await,
            Op::Reduce => {
                let start = self.held;
                let mut acc = self.eval_arg(id, elts, 1).await;
                let before = self.held;
                let list = self.eval_arg(id, elts, 2).await;
                let keep = start + (self.held - before);
                let (Value::List(items), Some(function)) = (&list, elts.first().copied()) else {
                    // The accumulator stands: `reduce` over nothing is the initial value.
                    self.report(id, list_arg_error("reduce", &list));
                    return acc;
                };
                for item in items {
                    // The function's own copy, and the list of its arguments.
                    let bytes = item.weigh(usize::MAX).unwrap_or(usize::MAX).saturating_add(CELL);
                    if !self.charge(id, bytes / WORK_BYTES) || !self.hold(id, bytes) {
                        break;
                    }
                    let before = self.held;
                    acc = self.apply(function, vec![acc, item.clone()]).await;
                    self.replaced(before, keep);
                }
                acc
            }
            Op::Case => self.case(id, elts).await,
            Op::If => {
                let branch = if self.eval_arg(id, elts, 0).await.is_truthy() { 1 } else { 2 };
                self.eval_arg(id, elts, branch).await
            }

            Op::Add | Op::Sub | Op::Mul | Op::Div | Op::Mod | Op::Pow | Op::Min | Op::Max => {
                match self.operands(id, op, elts).await {
                    Some((a, b)) => Value::Num(a.evaluate(binary_op(op), &b)),
                    None => Value::Num(Number::NAN),
                }
            }
            Op::Eq | Op::Ne | Op::Lt | Op::Le | Op::Gt | Op::Ge => {
                let Some((a, b)) = self.operands(id, op, elts).await else { return Value::Bool(false) };
                let ordering = a.compare(&b);
                Value::Bool(match op {
                    Op::Eq => ordering == Some(Ordering::Equal),
                    Op::Ne => ordering != Some(Ordering::Equal),
                    Op::Lt => ordering == Some(Ordering::Less),
                    Op::Le => matches!(ordering, Some(Ordering::Less | Ordering::Equal)),
                    Op::Gt => ordering == Some(Ordering::Greater),
                    _ => matches!(ordering, Some(Ordering::Greater | Ordering::Equal)),
                })
            }
            Op::Range => self.range(id, elts).await,

            Op::Not => Value::Bool(!self.eval_arg(id, elts, 0).await.is_truthy()),
            // `and` and `or` evaluate their second operand only when the first does not decide.
            Op::And => Value::Bool(
                self.eval_arg(id, elts, 0).await.is_truthy() && self.eval_arg(id, elts, 1).await.is_truthy(),
            ),
            Op::Or => Value::Bool(
                self.eval_arg(id, elts, 0).await.is_truthy() || self.eval_arg(id, elts, 1).await.is_truthy(),
            ),
            Op::Equiv => {
                let a = self.eval_arg(id, elts, 0).await;
                let b = self.eval_arg(id, elts, 1).await;
                Value::Bool(a == b)
            }

            Op::Concat => {
                let a = self.eval_arg(id, elts, 0).await;
                let b = self.eval_arg(id, elts, 1).await;
                match (a, b) {
                    // A longer copy of `a` is made while both are still there.
                    (Value::Str(mut a), Value::Str(b)) => {
                        if self.room(id, a.len() + b.len()) {
                            a.reserve_exact(b.len());
                            a.push_str(&b);
                        }
                        Value::Str(a)
                    }
                    (Value::List(mut a), Value::List(b)) => {
                        if self.room(id, (a.len() + b.len()) * CELL) {
                            a.reserve_exact(b.len());
                            a.extend(b);
                        }
                        Value::List(a)
                    }
                    _ => {
                        self.report(
                            id,
                            "Error in CONCAT operation: both arguments must be strings or both must be lists",
                        );
                        Value::Undefined
                    }
                }
            }
            Op::StrOf => {
                let value = self.eval_arg(id, elts, 0).await;
                Value::Str(self.display(id, &value))
            }
            Op::FormatNumber => {
                let pattern = self.eval_arg(id, elts, 0).await;
                let value = self.eval_arg(id, elts, 1).await;
                let formatted = match (&pattern, &value) {
                    (Value::Str(pattern), Value::Num(value)) => {
                        format_number(pattern, value).map_err(|err| err.to_string())
                    }
                    (Value::Str(_), other) => Err(format!("expected a number, got {}", other.display_excerpt())),
                    (other, _) => Err(format!("the pattern must be a string, got {}", other.display_excerpt())),
                };
                Value::Str(formatted.unwrap_or_else(|problem| {
                    self.report(id, format!("format-number: {problem}"));
                    String::new()
                }))
            }
            Op::Json => match self.eval_arg(id, elts, 0).await {
                Value::Str(text) => {
                    let room = MAX_HELD.saturating_sub(self.held + self.vars_held + self.errors_held);
                    if !self.charge(id, text.len() / WORK_BYTES) {
                        return Value::Undefined;
                    }
                    let read = {
                        let room = Allowance::new(&self.memory, room);
                        let read = read_json(&text, &room);
                        self.adopt(&room);
                        read
                    };
                    match read {
                        Ok(value) => value,
                        Err(ReadError::Short(Short::TooLarge)) => {
                            self.halt(id, TOO_MUCH_MEMORY);
                            Value::Undefined
                        }
                        Err(ReadError::Short(Short::Busy)) => {
                            self.halt(id, BUSY);
                            Value::Undefined
                        }
                        Err(ReadError::Syntax(err)) => {
                            self.report(id, format!("Error in JSON operation: {err}"));
                            Value::Undefined
                        }
                    }
                }
                other => {
                    self.report(id, format!("Error in JSON operation: expected a string, got {}", other.kind()));
                    Value::Undefined
                }
            },
            Op::Length => Value::from(match self.eval_arg(id, elts, 0).await {
                Value::Record(record) => record.len(),
                Value::List(items) => items.len(),
                // Counted as every other Graffiticode component counts it: in UTF-16 units.
                Value::Str(s) => s.encode_utf16().count(),
                _ => 0,
            } as f64),

            Op::Get => {
                let key = self.eval_arg(id, elts, 0).await;
                let container = self.eval_arg(id, elts, 1).await;
                self.select(id, &container, key).unwrap_or_else(|| {
                    self.report(id, format!("get: expected a record or list, got {}", container.kind()));
                    Value::Undefined
                })
            }
            // `VAL` is what the parser lowers a destructuring pattern to. A pattern that does
            // not fit its value binds nothing rather than failing.
            Op::Val => {
                let key = self.eval_arg(id, elts, 0).await;
                let container = self.eval_arg(id, elts, 1).await;
                self.select(id, &container, key).unwrap_or(Value::Undefined)
            }
            Op::Nth => {
                let index = self.eval_arg(id, elts, 0).await;
                let container = self.eval_arg(id, elts, 1).await;
                if !matches!(index, Value::Num(_)) {
                    self.report(id, format!("nth: expected a number, got {}", index.kind()));
                    return Value::Undefined;
                }
                self.select(id, &container, index).unwrap_or_else(|| {
                    self.report(id, format!("nth: expected a list or record, got {}", container.kind()));
                    Value::Undefined
                })
            }
            Op::Set => {
                let key = self.eval_arg(id, elts, 0).await;
                let value = self.eval_arg(id, elts, 1).await;
                match self.eval_arg(id, elts, 2).await {
                    Value::Record(mut record) => {
                        let key = self.key(id, key);
                        // A longer copy of the record may be made while it is still there.
                        if self.room(id, (record.len() + 1) * ENTRY) {
                            record.reserve_exact(1);
                            record.insert(key, value);
                        }
                        Value::Record(record)
                    }
                    other => {
                        self.report(id, format!("set: expected a record, got {}", other.kind()));
                        Value::Undefined
                    }
                }
            }

            Op::Hd | Op::Tl | Op::Last | Op::IsEmpty => {
                let Some(mut items) = self.list_arg(id, op, elts, 0).await else {
                    return match op {
                        Op::Tl => Value::List(Vec::new()),
                        Op::IsEmpty => Value::Bool(false),
                        _ => Value::Null,
                    };
                };
                match op {
                    Op::IsEmpty => Value::Bool(items.is_empty()),
                    Op::Hd | Op::Tl | Op::Last if items.is_empty() => {
                        let (what, fallback) = match op {
                            Op::Hd => ("head", Value::Null),
                            Op::Tl => ("tail", Value::List(Vec::new())),
                            _ => ("last element", Value::Null),
                        };
                        self.report(id, format!("Error in {op} operation: empty list has no {what}"));
                        fallback
                    }
                    Op::Hd => items.swap_remove(0),
                    Op::Tl if !self.room(id, (items.len() - 1) * CELL) => Value::Undefined,
                    Op::Tl => Value::List(items.split_off(1)),
                    _ => items.pop().unwrap_or(Value::Null),
                }
            }
            Op::Cons | Op::Append => {
                let item = self.eval_arg(id, elts, 0).await;
                match self.list_arg(id, op, elts, 1).await {
                    Some(mut items) => {
                        let at = if *op == Op::Cons { 0 } else { items.len() };
                        // A longer copy of the list is made while it is still there.
                        if self.room(id, (items.len() + 1) * CELL) {
                            items.reserve_exact(1);
                            items.insert(at, item);
                        }
                        Value::List(items)
                    }
                    None => Value::List(vec![item]),
                }
            }
            Op::Drop | Op::Take => {
                let count = self.eval_arg(id, elts, 0).await;
                let Some(mut items) = self.list_arg(id, op, elts, 1).await else { return Value::List(Vec::new()) };
                // A negative count is taken from the end, as in a slice.
                let split = slice_index(&count, items.len());
                let kept = if *op == Op::Drop { items.len() - split } else { split };
                if !self.room(id, kept * CELL) {
                    return Value::Undefined;
                }
                Value::List(if *op == Op::Drop {
                    items.split_off(split)
                } else {
                    items.truncate(split);
                    // What it gave up is given back, not kept as spare room.
                    items.shrink_to_fit();
                    items
                })
            }

            Op::Data => self.data_form(id, elts).await,
            Op::Use => match self.schema_of(id, elts).await {
                Some(_) => Value::Record(Record::new()),
                None => Value::Null,
            },
            Op::Print => {
                let value = self.eval_arg(id, elts, 0).await;
                Value::Record([(Key::tag("print"), value)].into_iter().collect())
            }
            Op::Log => {
                let value = self.eval_arg(id, elts, 0).await;
                let text = self.display(id, &value);
                tracing::info!(target: "graffiticode::log", "LOG: {text}");
                value
            }
            Op::GetVar => {
                let name = self.eval_arg(id, elts, 0).await;
                let name = self.display(id, &name);
                let value = match (self.vars.get(&name), name.as_str()) {
                    (Some(value), _) => value,
                    (None, "data") => self.data,
                    (None, "config") => self.config,
                    (None, _) => return Value::Undefined,
                };
                let copy = self.fits(value).then(|| value.clone());
                self.copied(id, copy)
            }
            Op::SetVar => {
                let name = self.eval_arg(id, elts, 0).await;
                let name = self.display(id, &name);
                // The name is held until it is with the variables.
                if !self.hold(id, name.len()) {
                    return Value::Undefined;
                }
                let value = self.eval_arg(id, elts, 1).await;
                let bytes = value.weigh(usize::MAX).unwrap_or(usize::MAX);
                if !self.charge(id, bytes / WORK_BYTES) || !self.room(id, bytes.saturating_add(BINDING)) {
                    return Value::Undefined;
                }
                let stored = value.clone();
                let variable = |name: &str, value: &Value| BINDING + name.len() + value.weigh(usize::MAX).unwrap_or(0);
                if let Some(old) = self.vars.get(&name) {
                    self.vars_held -= variable(&name, old);
                }
                self.vars_held += variable(&name, &stored);
                self.vars.insert(name, stored);
                value
            }
            // The value was resolved by name when the program was saved; a private one was
            // stored encrypted. One that cannot be opened is passed through as it is.
            Op::GetValPublic => self.eval_arg(id, elts, 1).await,
            Op::GetValPrivate => match self.eval_arg(id, elts, 1).await {
                Value::Str(stored) => Value::Str(self.keyring.decrypt(&stored).unwrap_or(stored)),
                other => other,
            },

            Op::Error | Op::Binding | Op::Of | Op::Dialect(_) => {
                self.report(id, format!("1004: No visitor method defined for '{op}'."));
                Value::Undefined
            }
        }
    }

    /// A sequence of expressions has the value of its last. A function followed by expressions
    /// is an application: the parser folds `<x y: add x y> 10` itself, but leaves a
    /// parenthesized function (`(add) 1`, `(<x y: add x y>) 10`) as a bare sequence.
    async fn sequence(&mut self, id: NodeId, elts: &[NodeId], mut args: Option<Vec<Value>>) -> Value {
        if let [function, rest @ ..] = elts
            && !rest.is_empty()
            && self.is_function(*function)
        {
            let operands = self.values(id, rest).await;
            return self.apply(*function, operands).await;
        }
        let mut last = Value::Str(String::new());
        let start = self.held;
        for (i, &elt) in elts.iter().enumerate() {
            if self.halted {
                break;
            }
            if i + 1 == elts.len() {
                self.args = args.take();
            }
            let before = self.held;
            last = self.eval(elt).await;
            self.replaced(before, start);
        }
        last
    }

    fn is_function(&self, id: NodeId) -> bool {
        matches!(self.ast.get(self.ast.unparenthesized(id)), Some(Node::Form { op: Op::Lambda, .. }))
    }

    /// With no application in progress a lambda is itself the value. Given fewer arguments
    /// than parameters (`(add) 1`) it is partially applied: a lambda over the parameters still
    /// unbound. Otherwise its body is evaluated with the parameters bound.
    async fn lambda(&mut self, id: NodeId, elts: &[NodeId], args: Option<Vec<Value>>) -> Value {
        let ast = self.ast;
        let list = elts.first().and_then(|&list| ast.get(list)).map(Node::elts).unwrap_or_default();
        let names = || {
            list.iter().filter_map(|&param| match ast.get(param) {
                Some(Node::Ident(name)) => Some(name),
                _ => None,
            })
        };
        // The names are copied, then bound: found room for before either, and held while bound.
        let (count, text) = names().fold((0, 0), |(count, text), name| (count + 1, text + name.len()));
        if !self.charge(id, list.len() + text / WORK_BYTES) || !self.hold(id, count * BINDING + text) {
            return Value::Undefined;
        }
        let mut params = Vec::with_capacity(count);
        params.extend(names().cloned());
        let Some(args) = args else { return Value::Lambda(Lambda { params }) };
        if !args.is_empty() && args.len() < params.len() {
            return Value::Lambda(Lambda { params: params.split_off(args.len()) });
        }
        self.scopes.push(params.into_iter().zip(args).collect());
        let value = self.eval_arg(id, elts, 1).await;
        self.scopes.pop();
        value
    }

    async fn record(&mut self, id: NodeId, elts: &[NodeId]) -> Value {
        let ast = self.ast;
        if !self.hold(id, elts.len() * ENTRY) {
            return Value::Undefined;
        }
        let mut record = Record::with_capacity(elts.len());
        for &elt in elts {
            if self.halted {
                break;
            }
            let Some(Node::Form { op: Op::Binding, elts: pair }) = ast.get(elt) else {
                self.report(elt, "A record field must be a binding.");
                continue;
            };
            let before = self.held;
            let key = self.eval_arg(elt, pair, 0).await;
            let key = self.key(elt, key);
            let value = self.eval_arg(elt, pair, 1).await;
            record.insert(key, value);
            self.placed(before, 2 * CELL);
        }
        // Fewer than were written, where a name was written twice.
        if record.len() < record.capacity() && self.spare(record.len() * ENTRY) {
            record.shrink_to_fit();
        }
        Value::Record(record)
    }

    /// `map` and `filter` pass each element as ONE argument.
    async fn map_or_filter(&mut self, id: NodeId, op: &Op, elts: &[NodeId]) -> Value {
        let word = if *op == Op::Map { "map" } else { "filter" };
        let (items, function) = match (self.eval_arg(id, elts, 1).await, elts.first()) {
            (Value::List(items), Some(&function)) => (items, function),
            (other, _) => {
                self.report(id, list_arg_error(word, &other));
                return Value::List(Vec::new());
            }
        };
        if !self.hold(id, items.len() * CELL) {
            return Value::Undefined;
        }
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            if self.halted {
                break;
            }
            let before = self.held;
            if *op == Op::Map {
                out.push(self.apply(function, vec![item]).await);
                self.placed(before, CELL);
                continue;
            }
            // The function's own copy: the item itself may be kept.
            let bytes = item.weigh(usize::MAX).unwrap_or(usize::MAX);
            if !self.charge(id, bytes / WORK_BYTES) || !self.hold(id, bytes) {
                break;
            }
            if self.apply(function, vec![item.clone()]).await.is_truthy() {
                out.push(item);
            }
            self.held = before;
        }
        if out.len() < out.capacity() && self.spare(out.len() * CELL) {
            out.shrink_to_fit();
        }
        Value::List(out)
    }

    /// The first clause whose pattern matches wins, and its pattern's variables are bound for
    /// its value only. With no match the value is an empty record.
    async fn case(&mut self, id: NodeId, elts: &[NodeId]) -> Value {
        let ast = self.ast;
        let subject = self.eval_arg(id, elts, 0).await;
        for &clause in elts.iter().skip(1) {
            let Some(Node::Form { op: Op::Of, elts: clause }) = ast.get(clause) else { continue };
            let &[pattern, value] = clause.as_slice() else { continue };
            let (matched, bindings, work, held, short) = {
                let room = Allowance::new(
                    &self.memory,
                    MAX_HELD.saturating_sub(self.held + self.vars_held + self.errors_held),
                );
                let mut matching = Matching { ast, bindings: Vec::new(), work: 0, held: 0, room: &room };
                let matched = matching.bind(pattern, &subject);
                let Matching { bindings, work, held, .. } = matching;
                self.adopt(&room);
                (matched, bindings, work, held, room.short())
            };
            if work > MAX_MATCH_WORK {
                self.halt(id, TOO_MUCH_WORK);
            }
            if short == Some(Short::Busy) {
                self.halt(id, BUSY);
            }
            if !self.charge(id, work) || !self.room(id, held) {
                return Value::Undefined;
            }
            if matched {
                self.held += held;
                self.scopes.push(bindings);
                let value = self.eval(value).await;
                self.scopes.pop();
                return value;
            }
        }
        Value::Record(Record::new())
    }

    async fn operands(&mut self, id: NodeId, op: &Op, elts: &[NodeId]) -> Option<(Decimal, Decimal)> {
        let a = self.eval_arg(id, elts, 0).await;
        let b = self.eval_arg(id, elts, 1).await;
        match (Decimal::from_value(&a), Decimal::from_value(&b)) {
            (Ok(a), Ok(b)) => Some((a, b)),
            (Err(err), _) | (_, Err(err)) => {
                self.report(id, format!("Error in {op} operation: {err}"));
                None
            }
        }
    }

    async fn list_arg(&mut self, id: NodeId, op: &Op, elts: &[NodeId], index: usize) -> Option<Vec<Value>> {
        match self.eval_arg(id, elts, index).await {
            Value::List(items) => Some(items),
            other => {
                self.report(id, format!("Error in {op} operation: expected a list, got {}", other.kind()));
                None
            }
        }
    }

    async fn range(&mut self, id: NodeId, elts: &[NodeId]) -> Value {
        let start = self.eval_arg(id, elts, 0).await;
        let end = self.eval_arg(id, elts, 1).await;
        let step = self.eval_arg(id, elts, 2).await;
        let bounds = [&start, &end, &step].map(Decimal::from_value);
        let [Ok(start), Ok(end), Ok(step)] = bounds else {
            let err = bounds.into_iter().find_map(Result::err).expect("a bound failed to parse");
            self.report(id, format!("Error in RANGE operation: {err}"));
            return Value::List(Vec::new());
        };
        let problem = if step.is_zero() {
            Some("step cannot be zero")
        } else if !(start.is_finite() && end.is_finite() && step.is_finite()) {
            Some("start, end and step must be finite")
        } else {
            None
        };
        if let Some(problem) = problem {
            self.report(id, format!("Error in RANGE operation: {problem}"));
            return Value::List(Vec::new());
        }
        let toward = if step.compare(&Decimal::from(0.0)) == Some(Ordering::Greater) {
            Ordering::Less
        } else {
            Ordering::Greater
        };
        let mut items = Vec::new();
        let mut current = start;
        while current.compare(&end) == Some(toward) {
            self.breathe().await;
            if items.len() == MAX_RANGE {
                self.report(id, format!("Error in RANGE operation: more than {MAX_RANGE} elements"));
                return Value::List(Vec::new());
            }
            if items.len() == items.capacity() {
                // A longer copy of the list is made while it is still there.
                let more = items.capacity().max(4).min(MAX_RANGE - items.capacity());
                if !self.room(id, (items.capacity() + more) * CELL) || !self.hold(id, more * CELL) {
                    return Value::Undefined;
                }
                items.reserve_exact(more);
            }
            let number = current.clone().into_number();
            if !self.charge(id, NODE_WORK as usize) || !self.hold(id, number.weigh()) {
                return Value::Undefined;
            }
            items.push(Value::Num(number));
            current = current.apply(BinaryOp::Add, &step);
        }
        if self.spare(items.len() * CELL) {
            items.shrink_to_fit();
        }
        Value::List(items)
    }

    /// `data <fallback>`: the upstream value merged over the fallback, or the fallback alone
    /// when nothing is bound upstream. With `data use "<lang>"` the upstream value must first
    /// conform to that language's schema.
    async fn data_form(&mut self, id: NodeId, elts: &[NodeId]) -> Value {
        let ast = self.ast;
        let arg = elts.first().map(|&arg| ast.unparenthesized(arg));
        let (fallback, schema) = match arg.and_then(|arg| Some((arg, ast.get(arg)?))) {
            Some((used, Node::Form { op: Op::Use, elts })) => match self.schema_of(used, elts).await {
                Some(schema) => (Value::Record(Record::new()), Some(schema)),
                None => return Value::Null,
            },
            _ => (self.eval_arg(id, elts, 0).await, None),
        };
        let upstream = self.data;
        // The schema check and the merge each go through a copy of all of it, one at a time. A
        // list is merged as a record, by index.
        let fields = match upstream {
            Value::Record(record) => record.len(),
            Value::List(items) => items.len(),
            _ => 0,
        };
        let weight = upstream.weigh(usize::MAX).unwrap_or(usize::MAX).saturating_add(fields * (ENTRY + CELL));
        if !self.charge(id, weight / WORK_BYTES) || !self.room(id, weight) {
            return Value::Undefined;
        }
        let bound = match upstream {
            Value::Undefined | Value::Null => false,
            Value::Record(record) => !record.is_empty(),
            Value::List(items) => !items.is_empty(),
            _ => true,
        };
        if !bound {
            return fallback;
        }
        if let Some(schema) = schema {
            let violations = schema.validate(&upstream.to_json().unwrap_or(Json::Null));
            if !violations.is_empty() {
                for violation in violations {
                    self.report(id, violation);
                }
                return Value::Null;
            }
        }
        let mut merged = match fallback {
            Value::Record(record) => record,
            _ => Record::new(),
        };
        // The fallback's own fields may move to a longer record too.
        if !self.room(id, weight.saturating_add(merged.len() * ENTRY)) {
            return Value::Undefined;
        }
        merged.reserve_exact(fields);
        match upstream {
            Value::Record(record) => merged.extend(record.iter().map(|(key, value)| (key.clone(), value.clone()))),
            Value::List(items) => {
                merged.extend(items.iter().enumerate().map(|(i, item)| (Key::tag(i.to_string()), item.clone())))
            }
            _ => {}
        }
        Value::Record(merged)
    }

    /// The schema a `USE` node names, or `None` after reporting why there is none.
    async fn schema_of(&mut self, id: NodeId, elts: &[NodeId]) -> Option<std::sync::Arc<LanguageSchema>> {
        let lang = match self.eval_arg(id, elts, 0).await {
            Value::Str(lang) => lang,
            _ => String::new(),
        };
        if !(3..=5).contains(&lang.len()) || !lang.bytes().all(|b| b.is_ascii_digit()) {
            self.report(id, format!("use: argument must be a language id, got \"{lang}\""));
            return None;
        }
        match self.schemas.schema(&lang).await {
            Ok(schema) => Some(schema),
            Err(err) => {
                self.report(id, format!("use: failed to load L{lang}/schema.json: {err}"));
                None
            }
        }
    }
}

fn binary_op(op: &Op) -> BinaryOp {
    match op {
        Op::Add => BinaryOp::Add,
        Op::Sub => BinaryOp::Sub,
        Op::Mul => BinaryOp::Mul,
        Op::Div => BinaryOp::Div,
        Op::Mod => BinaryOp::Mod,
        Op::Pow => BinaryOp::Pow,
        Op::Min => BinaryOp::Min,
        Op::Max => BinaryOp::Max,
        other => unreachable!("{other} is not arithmetic"),
    }
}

/// `get` on a missing key is `undefined` by design, so `map (fn) (get "items" (data {}))` with
/// nothing bound upstream is a common mistake; name it.
fn list_arg_error(word: &str, value: &Value) -> String {
    let got = match value {
        Value::Undefined => "undefined (a missing key or unbound upstream?)",
        other => other.kind(),
    };
    format!("{word}: expected a list, got {got}")
}

/// Where a count splits a list of `len`: clamped to the list, and counted from the end when
/// negative.
fn slice_index(count: &Value, len: usize) -> usize {
    let n = match count {
        Value::Num(n) => n.to_f64(),
        Value::Str(s) => s.trim().parse().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        _ => f64::NAN,
    };
    let n = if n.is_nan() { 0.0 } else { n.trunc() };
    if n < 0.0 { (len as f64 + n).max(0.0) as usize } else { n.min(len as f64) as usize }
}

/// One attempt to match a value against a pattern. A pattern may name a field, or share a node,
/// any number of times, so what matching costs is counted as it goes; past [`MAX_MATCH_WORK`] or
/// its `room` nothing matches, and the caller halts.
struct Matching<'a> {
    ast: &'a Ast,
    bindings: Vec<(String, Value)>,
    work: usize,
    held: usize,
    room: &'a Allowance,
}

impl Matching<'_> {
    /// Matches `value` against the pattern at `pattern`, collecting the variables it binds. Lists
    /// match EXACTLY their length; records are OPEN (a record pattern names the keys it needs, and
    /// extra keys are ignored).
    fn bind(&mut self, pattern: NodeId, value: &Value) -> bool {
        self.work += NODE_WORK as usize;
        if self.work > MAX_MATCH_WORK {
            return false;
        }
        match (self.ast.get(pattern), value) {
            (Some(Node::Ident(name)), _) => {
                let bytes = BINDING + name.len() + value.weigh(usize::MAX).unwrap_or(0);
                self.work += bytes / WORK_BYTES;
                self.held += bytes;
                if self.work > MAX_MATCH_WORK || self.room.take(bytes, 0).is_err() {
                    return false;
                }
                self.bindings.push((name.clone(), value.clone()));
                true
            }
            (Some(Node::Tag(name)), _) if name == "_" => true,
            (Some(Node::Tag(name)), Value::Tag(tag)) => name == tag,
            (Some(Node::Num(n)), Value::Num(m)) => n == m,
            (Some(Node::Str(s)), Value::Str(t)) => s == t,
            (Some(Node::Bool(b)), Value::Bool(c)) => b == c,
            (Some(Node::Null), Value::Null) => true,
            (Some(Node::Form { op: Op::List, elts }), Value::List(items)) => {
                elts.len() == items.len() && elts.iter().zip(items).all(|(&elt, item)| self.bind(elt, item))
            }
            (Some(Node::Form { op: Op::Record, elts }), Value::Record(record)) => elts.iter().all(|&field| {
                let Some(Node::Form { op: Op::Binding, elts: pair }) = self.ast.get(field) else { return false };
                let &[key, pattern] = pair.as_slice() else { return false };
                let key = match self.ast.get(key) {
                    Some(Node::Tag(name)) => Key::tag(name.as_str()),
                    Some(Node::Str(name)) => Key::str(name.as_str()),
                    Some(Node::Num(n)) => Key::num(n.clone()),
                    _ => return false,
                };
                match record.get(&key) {
                    Some(Value::Undefined) | None => false,
                    Some(field) => self.bind(pattern, field),
                }
            }),
            _ => false,
        }
    }
}

/// What an evaluation keeps of its errors is within its limits and its lease. (The JSON and
/// `case` tests are from the review of c90b7f23.)
#[cfg(test)]
mod error_leases {
    use super::*;
    use serde_json::json;

    /// A lease that grants while `open`, and remembers a refusal.
    #[derive(Default)]
    struct Gate {
        open: std::sync::atomic::AtomicBool,
        refused: std::sync::atomic::AtomicBool,
    }

    impl crate::memory::Lease for Gate {
        fn grow(&self, _: usize) -> Grant {
            if self.open.load(Relaxed) { Grant::Granted } else { Grant::Busy }
        }
        fn refuse(&self) {
            self.refused.store(true, Relaxed);
        }
    }

    /// A structured error the pool hasn't room for: kept, cut short, once per act the compile
    /// reserved room for; otherwise the request is refused and it isn't kept.
    #[tokio::test]
    async fn an_acts_account_is_kept_in_the_room_reserved_for_it() {
        let program = json!({ "1": { "tag": "NULL", "elts": [] }, "root": 1 });
        let ast = Ast::from_json(&program).unwrap();
        let gate = std::sync::Arc::new(Gate::default());
        let memory = crate::memory::Memory::pooled(gate.clone());
        let mut exec = ExecContext::new(crate::exec::Identity { memory, ..Default::default() });
        gate.open.store(true, Relaxed);
        exec.reserve_act_room(1).unwrap();
        gate.open.store(false, Relaxed);
        let keys = Keyring::new();
        let mut cx = Evaluator::new(Context {
            ast: &ast,
            program: &program,
            dialect: &crate::L0000,
            schemas: &crate::NoSchemas,
            keyring: &keys,
            data: &Value::Undefined,
            config: &Value::Undefined,
            exec: &mut exec,
        });
        cx.report_diagnostic(Diagnostic::new("w".repeat(9_000)));
        assert_eq!(cx.errors.len(), 1, "the act's account is kept");
        assert!(cx.errors[0].message.len() <= crate::memory::ACT_NOTE + 3);
        assert!(!cx.halted && !gate.refused.load(Relaxed));
        cx.report_diagnostic(Diagnostic::new("w".repeat(9_000)));
        assert!(cx.halted && gate.refused.load(Relaxed), "a second, with no act to hold it, is refused");
        assert!(cx.errors.iter().all(|error| !error.message.starts_with("ww") || error.message.len() <= 2_051));
        assert_eq!(cx.errors.iter().filter(|error| error.message.starts_with('w')).count(), 1);
    }

    async fn check_nested_allowance(program: Json) {
        let ast = Ast::from_json(&program).unwrap();
        let mut exec = ExecContext::new(Default::default());
        let keys = Keyring::new();
        let mut cx = Evaluator::new(Context {
            ast: &ast,
            program: &program,
            dialect: &crate::L0000,
            schemas: &crate::NoSchemas,
            keyring: &keys,
            data: &Value::Undefined,
            config: &Value::Undefined,
            exec: &mut exec,
        });
        cx.report(ast.root(), "m".repeat(9000));
        // Simulate an almost-full evaluation without allocating the other values.
        let available = 6000;
        cx.held = MAX_HELD - cx.errors_held - available;
        cx.leased.store(MAX_HELD - available, Relaxed);
        cx.eval(ast.root()).await;
        assert!(cx.halted);
        assert!(cx.leased.load(Relaxed) <= MAX_HELD, "leased {} vs {MAX_HELD}", cx.leased.load(Relaxed));
    }

    #[tokio::test]
    async fn json_respects_held_errors() {
        check_nested_allowance(json!({
            "1":{"tag":"STR","elts":[json!("a".repeat(4000)).to_string()]},
            "2":{"tag":"JSON","elts":[1]}, "root":2
        }))
        .await;
    }

    #[tokio::test]
    async fn case_respects_held_errors() {
        check_nested_allowance(json!({
            "1":{"tag":"STR","elts":["a".repeat(4000)]}, "2":{"tag":"IDENT","elts":["x"]},
            "3":{"tag":"OF","elts":[2,2]}, "4":{"tag":"CASE","elts":[1,3]}, "root":4
        }))
        .await;
    }
}
