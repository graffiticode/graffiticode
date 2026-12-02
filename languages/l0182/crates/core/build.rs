// SPDX-License-Identifier: MIT

//! Embeds the installed surveys, `packages/core/data/*.json`, in the crate.
//!
//! The TypeScript compiler reads that directory at compile time; the Rust one carries the same
//! files in its binary, so the runtime image needs nothing beside the binary and `static/`.
//! The directory stays the single source of truth: adding a survey there and rebuilding is all
//! either implementation needs.
//!
//! It also embeds the private preservation manifest (`src/preserve.rs`), the file named by
//! `L0182_PRESERVATION_MANIFEST`, after checking its full SHA-256 against the committed
//! `preservation.lock.json`. Without the variable the lock must name no manifest. A mismatch
//! either way fails the build.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    let data = manifest.join("../../packages/core/data");
    println!("cargo:rerun-if-changed={}", data.display());

    let mut names: Vec<String> = fs::read_dir(&data)
        .unwrap_or_else(|e| panic!("reading {}: {e}", data.display()))
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        // Not a hidden file: a deploy snapshot packed on macOS carries an AppleDouble `._<name>`
        // beside each file, which is metadata, not a survey.
        .filter(|name| name.ends_with(".json") && !name.starts_with('.'))
        .collect();
    names.sort();

    let mut out = String::from(
        "/// Every installed survey file: its name, and its text.\npub static FILES: &[(&str, &str)] = &[\n",
    );
    for name in &names {
        let path = fs::canonicalize(data.join(name)).expect("the survey file exists");
        println!("cargo:rerun-if-changed={}", path.display());
        out.push_str(&format!("    ({name:?}, include_str!({:?})),\n", path.display().to_string()));
    }
    out.push_str("];\n");
    let dest = Path::new(&env::var("OUT_DIR").expect("cargo sets OUT_DIR")).join("surveys.rs");
    fs::write(dest, out).expect("writing surveys.rs");

    preservation(&manifest);
}

/// Writes `preservation.rs`: the lock's text and, when the lock names one, the manifest's bytes.
fn preservation(crate_dir: &Path) {
    use sha2::{Digest, Sha256};

    let lock_path =
        fs::canonicalize(crate_dir.join("preservation.lock.json")).expect("preservation.lock.json exists");
    println!("cargo:rerun-if-changed={}", lock_path.display());
    println!("cargo:rerun-if-env-changed=L0182_PRESERVATION_MANIFEST");
    let lock: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&lock_path).expect("reading preservation.lock.json"))
            .expect("preservation.lock.json is JSON");
    let locked = match &lock["manifest"] {
        serde_json::Value::Null => None,
        serde_json::Value::String(digest) => Some(digest.clone()),
        _ => panic!("preservation.lock.json's manifest is null or a SHA-256"),
    };
    let given = env::var("L0182_PRESERVATION_MANIFEST").ok().filter(|p| !p.is_empty());
    let manifest = match (given, locked) {
        (None, None) => "None".to_owned(),
        (None, Some(_)) => {
            panic!("preservation.lock.json names a manifest: set L0182_PRESERVATION_MANIFEST to the private file")
        }
        (Some(_), None) => panic!("L0182_PRESERVATION_MANIFEST is set, but preservation.lock.json names no manifest"),
        (Some(path), Some(expected)) => {
            let path = fs::canonicalize(&path).expect("L0182_PRESERVATION_MANIFEST names a file");
            println!("cargo:rerun-if-changed={}", path.display());
            let bytes = fs::read(&path).expect("reading the preservation manifest");
            let digest = hex::encode(Sha256::digest(&bytes));
            // Full digest, never a prefix: the generation label is only a name for it.
            assert!(
                digest == expected,
                "the preservation manifest's SHA-256 isn't the one preservation.lock.json names"
            );
            format!("Some(include_bytes!({:?}))", path.display().to_string())
        }
    };
    let out = format!(
        "/// `preservation.lock.json`, as committed.\npub static LOCK: &str = include_str!({:?});\n\
         /// The private manifest the lock names, verified by digest.\npub static MANIFEST: Option<&[u8]> = {manifest};\n",
        lock_path.display().to_string()
    );
    let dest = Path::new(&env::var("OUT_DIR").expect("cargo sets OUT_DIR")).join("preservation.rs");
    fs::write(dest, out).expect("writing preservation.rs");
}
