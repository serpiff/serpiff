//! Ensures `web/dist` exists before `rust-embed` tries to fold it into the
//! binary.
//!
//! The real contents come from `npm run build` in `web/` (stage 4). Until
//! then — and in any checkout that hasn't run that build — `web/dist` may
//! not exist at all, which `rust-embed` treats as a hard compile error
//! rather than an empty folder. So: if it's missing, create it with a
//! placeholder `index.html` good enough to prove the server's static
//! fallback route works. `web/dist` stays git-ignored either way; this file
//! only ever touches the build directory, never the working tree the way a
//! generated source file would.

use std::path::PathBuf;

fn main() {
    // `CARGO_MANIFEST_DIR` (this crate's own directory), not a path relative
    // to the process's current directory: cargo happens to run build
    // scripts with the package root as cwd, so a relative path would work
    // today, but only by accident of that detail.
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let dist = manifest_dir.join("../../web/dist");

    if !dist.exists() {
        std::fs::create_dir_all(&dist).expect("create web/dist");
        std::fs::write(
            dist.join("index.html"),
            "<!doctype html>\n\
             <html><head><meta charset=\"utf-8\"><title>serpiff</title></head>\n\
             <body>serpiff — build the web UI with <code>npm run build</code></body>\n\
             </html>\n",
        )
        .expect("write placeholder web/dist/index.html");
    }

    println!("cargo:rerun-if-changed={}", dist.display());
}
