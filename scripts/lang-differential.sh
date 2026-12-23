#!/usr/bin/env bash
# TypeScript-vs-Rust differential test for the languages under languages/
# (docs/typescript-reference-compilers.md). Run by each language's `npm test`.
#
# For each language:
#   1. regenerate its conformance fixtures from the current TypeScript compiler
#      (`npm run rust:fixtures`), which compiles the corpus with packages/core;
#   2. "fixtures": compare them with the fixtures in the working tree. A difference means
#      the TypeScript's behavior differs from the reviewed expectations: review it, and
#      update the fixtures by hand as a change to the language (`npm run rust:fixtures`
#      then commit), never just to make a failure pass;
#   3. "rust": run the tests of crates/core (which reads the fixtures; the browser and server
#      crates are left to `cargo test`) against the regenerated fixtures, so Rust is
#      checked against what the TypeScript does now;
#   4. restore the language's files as they were, uncommitted edits included (unless --keep).
#
# Usage: scripts/lang-differential.sh [--keep] [lNNNN ...]   (default: every language
#        with a TypeScript compiler and a `rust:fixtures` script)
# Needs `npm ci` in languages/l0000 (the parser) and in each language (and in its packages/core
# when the mirror has its own lockfile), and cargo.
# Exits non-zero if any language fails either check.
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"

KEEP=0
LANGS=()
for a in "$@"; do
  case "$a" in
    --keep) KEEP=1 ;;
    *) LANGS+=("$a") ;;
  esac
done
if [ ${#LANGS[@]} -eq 0 ]; then
  for d in languages/l*/; do
    L=$(basename "$d")
    [ -f "$d/package.json" ] && [ -d "$d/crates" ] && [ -d "$d/packages/core" ] || continue
    node -e "process.exit(require('./$d/package.json').scripts?.['rust:fixtures'] ? 0 : 1)" && LANGS+=("$L")
  done
fi

# A stale node_modules (older than the lockfile) compiles with the wrong parser or kernel
# and shows up as a false difference: refuse it.
stale() {
  node -e '
    const dir = process.argv[1], lock = require(`./${dir}/package-lock.json`).packages;
    const bad = Object.entries(lock)
      .filter(([k, v]) => /^node_modules\/@graffiticode\/[^/]+$/.test(k) && !v.link)
      .filter(([k, v]) => { try { return require(`./${dir}/${k}/package.json`).version !== v.version; } catch { return true; } })
      .map(([k]) => k.slice(13));
    if (bad.length) { console.log(bad.join(" ")); process.exit(1); }' "$1"
}
# A mirror that is its own npm project (packages/core with its own lockfile, outside the
# language's workspaces) is installed and checked on its own.
DIRS=(languages/l0000)
for L in "${LANGS[@]}"; do
  DIRS+=("languages/$L")
  [ -f "languages/$L/packages/core/package-lock.json" ] && DIRS+=("languages/$L/packages/core")
done
for d in "${DIRS[@]}"; do
  if ! out=$(stale "$d"); then
    echo "stale install in $d ($out differs from package-lock.json): run npm ci there" >&2
    exit 2
  fi
done

FAIL=0
printf '%-7s %-9s %-6s %s\n' lang fixtures rust changed
for L in "${LANGS[@]}"; do
  D="languages/$L"
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/differential-$L.XXXXXX")" || { echo "mktemp failed" >&2; exit 2; }
  LOG="$WORK/log"
  # Back up the language's source files (tracked and untracked, not ignored).
  git ls-files -co --exclude-standard -- "$D" >"$WORK/before"
  rsync -a --files-from="$WORK/before" ./ "$WORK/backup/"

  if (cd "$D" && npm run -s rust:fixtures) >"$LOG" 2>&1; then
    git ls-files -co --exclude-standard -- "$D" >"$WORK/after"
    CHANGED=""
    while read -r f; do
      if [ ! -f "$WORK/backup/$f" ] || ! cmp -s "$f" "$WORK/backup/$f"; then
        CHANGED+="${f#"$D"/} "
      fi
    done <"$WORK/after"
    FIX=$([ -z "$CHANGED" ] && echo same || echo DIFFERS)
    # LANG_DIFFERENTIAL=1 runs the tests a language keeps out of the deploy's `cargo test --locked`
    # because they compare the Rust with mirror-written fixtures (L0187: tests/conformance.rs).
    if (cd "$D" && LANG_DIFFERENTIAL=1 cargo test --manifest-path crates/core/Cargo.toml --no-fail-fast --quiet) >>"$LOG" 2>&1; then RUST=pass; else RUST=FAIL; fi
  else
    FIX=GEN-FAIL; RUST=-; CHANGED=""
  fi
  printf '%-7s %-9s %-6s %s\n' "$L" "$FIX" "$RUST" "$CHANGED"

  OK=$([ "$FIX" = same ] && [ "$RUST" = pass ] && echo 1 || echo 0)
  if [ "$OK" -eq 0 ]; then
    FAIL=1
    echo "        log: $LOG" >&2
    if [ -n "${CI:-}" ]; then
      echo "::group::$L log"; cat "$LOG"; echo "::endgroup::"
      [ "$FIX" = DIFFERS ] && { echo "::group::$L fixture diff"; diff -ru "$WORK/backup/$D" "$D" | head -400; echo "::endgroup::"; }
    fi
  fi

  if [ "$KEEP" -eq 0 ]; then
    # Put every file back as it was; remove files the generator created.
    git ls-files -co --exclude-standard -- "$D" | sort >"$WORK/now"
    sort "$WORK/before" | comm -13 - "$WORK/now" | while read -r f; do rm -f "$f"; done
    rsync -a --files-from="$WORK/before" "$WORK/backup/" ./
  fi
  [ "$OK" -eq 1 ] && rm -rf "$WORK"
done
exit $FAIL
