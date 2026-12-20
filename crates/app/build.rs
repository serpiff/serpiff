use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    embed_chrome_extension();

    // The app's own commands reachable from the page. A command defined here
    // gets the permissions `allow-<command>` / `deny-<command>` generated
    // (docs/design.md §17 「メニュー」); the window is a remote origin, so
    // `on_listening` must grant them explicitly via `add_capability`.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "set_close_session_enabled",
            // docs/design.md §57, §109: the page hands over the zoom-in keys the Windows menu cannot match.
            "zoom_in",
            "quit_app",
            // docs/design.md §64: the page hands its `serpiff-` localStorage to the app.
            "save_local_storage",
            // docs/design.md §102: the page saves and reads the app's display preferences.
            "save_app_prefs",
            "load_app_prefs",
            // docs/design.md §48: the page shows the app's own dialogs and answers them.
            "get_app_dialogs",
            "answer_app_dialog",
            // docs/design.md §89: the page learns its window's role and talks to the other one.
            "window_role",
            "window_fixed_mode",
            "open_new_window",
            "report_mode",
            "open_in_other_window",
            "focus_self",
            // docs/design.md §89: a window opened during an update asks for its stage.
            "updater_phase",
        ]),
    ))
    .expect("failed to run tauri-build");
}

/// Generates `$OUT_DIR/chrome_extension_files.rs` with the files of the Chrome extension
/// (`integrations/chrome/`, docs/design.md §37 「配布」) that the app writes out on launch.
///
/// The list is `git ls-files`, so an untracked file (`.DS_Store`, an editor's temp file, a
/// scratch file) is never embedded. The app is always built from a checkout, so a missing git or
/// an empty list fails the build instead of shipping an app without the extension. `tests/` and
/// the top-level `README*.md` are left out. A tracked file deleted in the working tree is
/// skipped (it is not part of the extension any more).
fn embed_chrome_extension() {
    let manifest_dir = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let root = manifest_dir.join("../..").canonicalize().unwrap();
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());

    let listing = git(&root, &["ls-files", "-z", "--", "integrations/chrome"]);
    let mut files: Vec<String> = listing
        .split(|b| *b == 0)
        .filter(|name| !name.is_empty())
        .map(|name| String::from_utf8(name.to_vec()).expect("non-UTF-8 file name"))
        .filter_map(|path| {
            let rel = path.strip_prefix("integrations/chrome/")?.to_string();
            let top_readme =
                !rel.contains('/') && rel.starts_with("README") && rel.ends_with(".md");
            let in_tests = rel.starts_with("tests/");
            (!top_readme && !in_tests && root.join(&path).is_file()).then_some(rel)
        })
        .collect();
    files.sort();
    assert!(
        files.iter().any(|f| f == "manifest.json"),
        "no integrations/chrome/manifest.json from `git ls-files`; the app must be built from a git checkout"
    );

    let mut code = String::from("pub static FILES: &[(&str, &[u8])] = &[\n");
    for rel in &files {
        let abs = root.join("integrations/chrome").join(rel);
        println!("cargo:rerun-if-changed={}", abs.display());
        code.push_str(&format!(
            "    ({rel:?}, include_bytes!({:?})),\n",
            abs.display().to_string()
        ));
    }
    code.push_str("];\n");
    std::fs::write(out.join("chrome_extension_files.rs"), code).unwrap();

    // Adding or removing a file changes the directory's mtime. The git index is deliberately not
    // watched (every `git add` / `status` would rebuild the app), so `git add`ing a file that
    // already sits untracked in the directory is not noticed until something else triggers a
    // rebuild. Release builds start clean, so they are not affected.
    println!(
        "cargo:rerun-if-changed={}",
        root.join("integrations/chrome").display()
    );
}

fn git(dir: &Path, args: &[&str]) -> Vec<u8> {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("failed to run git (the app embeds the Chrome extension from `git ls-files`)");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}
