//! Integration test against a real `clangd` (Issue #334, docs/design.md §8
//! "C++"; `c_files_hover_definition_and_calls_against_real_clangd` is the C case,
//! Issue #336, docs/design.md §8 "C").
//!
//! Not `#[ignore]`: per docs/design.md §1 "共通ルール（Rust）" ("開発機で
//! 通ること" is the standard), same as the other language-server tests —
//! this skips gracefully (with an `eprintln!`, not a silent pass) wherever
//! `clangd --version` doesn't run.
//!
//! The launch settings mirror `core::lsp::LspManager`'s C++ ones:
//! `--background-index --compile-commands-dir=<outside the worktree> --log=error`
//! (the directory holds `compile_commands.json`, written by hand here: there
//! is no CMake on the dev machine), `window.workDoneProgress` and the
//! background index's `$/progress` as the readiness signal, `didOpen` of one
//! translation unit right after `initialized` (clangd reports nothing before a
//! file is open), `didOpen` before the first request into a file, and the
//! definition hop for the outgoing calls of a declaration.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serpiff_lsp::{CallTarget, LspConfig, LspServer, LspState, Position, ReadinessSignal};
use tempfile::TempDir;

/// `true` when `clangd --version` runs. On macOS `/usr/bin/clangd` is the
/// xcrun shim: with no developer directory it would pop up an install dialog,
/// so check that first (the same care the sourcekit-lsp test takes).
fn clangd_available() -> bool {
    let is_shim = serpiff_lsp::find_command("clangd")
        .is_some_and(|path| path.parent() == Some(Path::new("/usr/bin")));
    if cfg!(target_os = "macos") && is_shim {
        let has_developer_dir = std::process::Command::new("xcode-select")
            .arg("-p")
            .output()
            .is_ok_and(|output| output.status.success());
        if !has_developer_dir {
            eprintln!("skipping clangd integration test: `xcode-select -p` failed");
            return false;
        }
    }
    match std::process::Command::new("clangd")
        .arg("--version")
        .output()
    {
        Ok(output) if output.status.success() => {
            eprintln!(
                "clangd: {}",
                String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
            );
            true
        }
        Ok(output) => {
            eprintln!(
                "skipping clangd integration test: `clangd --version` exited with {}",
                output.status
            );
            false
        }
        Err(e) => {
            eprintln!("skipping clangd integration test: `clangd` not runnable: {e}");
            false
        }
    }
}

const SHAPE_H: &str = "#pragma once
#include <string>

namespace geo {

/// Clamps a value into [lo, hi].
int clamp(int v, int lo, int hi);

/// Sums the values.
template <typename T>
T total(const T* values, int n) {
    T sum{};
    for (int i = 0; i < n; ++i) sum += values[i];
    return sum;
}

/// A shape with an area.
class Shape {
public:
    virtual ~Shape() = default;
    /// The area of the shape.
    virtual double area() const = 0;
    /// Returns a scaled copy.
    double scaled(double k) const;
    /// A label for the shape.
    std::string label() const;
protected:
    int id_ = 0;
};

class Square : public Shape {
public:
    explicit Square(double side) : side_(side) {}
    double area() const override;
private:
    double side_;
};

}  // namespace geo
";

const SHAPE_CPP: &str = "#include \"geo/shape.h\"

namespace geo {

int clamp(int v, int lo, int hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

double Shape::scaled(double k) const {
    return area() * k + clamp(1, 0, 2);
}

std::string Shape::label() const {
    return std::string(\"shape\") + std::to_string(id_);
}

double Square::area() const { return side_ * side_; }

}  // namespace geo
";

const MAIN_CPP: &str = "#include \"geo/shape.h\"

int main() {
    geo::Square sq(2.0);
    double a = sq.scaled(2.0);
    int values[2] = {1, 2};
    return geo::clamp(static_cast<int>(a), 0, geo::total(values, 2));
}
";

/// Writes the sources under `root` and `compile_commands.json` (absolute
/// paths, as every generator writes them) under `data`.
fn write_project(root: &Path, data: &Path) {
    std::fs::create_dir_all(root.join("include/geo")).unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("include/geo/shape.h"), SHAPE_H).unwrap();
    std::fs::write(root.join("src/shape.cpp"), SHAPE_CPP).unwrap();
    std::fs::write(root.join("src/main.cpp"), MAIN_CPP).unwrap();
    let entries: Vec<serde_json::Value> = ["main.cpp", "shape.cpp"]
        .iter()
        .map(|name| {
            serde_json::json!({
                "directory": root.to_string_lossy(),
                "arguments": [
                    "clang++",
                    "-std=c++17",
                    format!("-I{}", root.join("include").display()),
                    "-c",
                    root.join("src").join(name).to_string_lossy(),
                ],
                "file": root.join("src").join(name).to_string_lossy(),
            })
        })
        .collect();
    std::fs::create_dir_all(data).unwrap();
    std::fs::write(
        data.join("compile_commands.json"),
        serde_json::to_string_pretty(&entries).unwrap(),
    )
    .unwrap();
}

/// A config with the launch settings `core::lsp::LspManager` gives C++.
/// `first_open`: the translation unit to open right after `initialized`
/// (what `compile_commands::prepare` names).
fn clangd_config(
    root: &Path,
    data: &Path,
    first_open: Option<PathBuf>,
    outgoing_via_definition: bool,
) -> LspConfig {
    let mut config = LspConfig::new(root.to_path_buf());
    config.command = "clangd".to_string();
    config.args = vec![
        "--background-index".to_string(),
        format!("--compile-commands-dir={}", data.display()),
        "--log=error".to_string(),
    ];
    config.readiness_signal = Some(ReadinessSignal::ClangdBackgroundIndex);
    config.open_documents_language_id = Some("cpp".to_string());
    config.outgoing_via_definition = outgoing_via_definition;
    config.prelaunch_check = Some(Arc::new(move || Ok(first_open.clone())));
    config.initialize_timeout = Duration::from_secs(60);
    config.request_timeout = Duration::from_secs(30);
    // Long, so the escape hatch cannot fire before the index's `end` however
    // loaded the machine is: a Ready seen under this config came from the
    // index's `end`, not from the hatch (Issue #576). The test that checks the
    // entry is still `Starting` after 4 seconds, under the production 10
    // second hatch, sets the default back.
    config.ready_escape_hatch = Duration::from_secs(120);
    config
}

async fn wait_for_ready(server: &LspServer, timeout: Duration) -> Duration {
    let started = Instant::now();
    loop {
        match server.state() {
            LspState::Ready => return started.elapsed(),
            LspState::Failed => panic!("clangd failed: {:?}", server.failure()),
            state => {
                if started.elapsed() >= timeout {
                    panic!("clangd not ready within {timeout:?} (state: {state:?})");
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

/// The LSP position of the `occurrence`-th (0-based) `needle` in `text`,
/// `offset` chars into it.
fn position_of(text: &str, needle: &str, occurrence: usize, offset: usize) -> Position {
    let mut seen = 0;
    for (index, line) in text.lines().enumerate() {
        let mut from = 0;
        while let Some(found) = line[from..].find(needle) {
            let byte = from + found;
            if seen == occurrence {
                let char_idx = line[..byte].chars().count() + offset;
                return serpiff_lsp::position_from_char(index as u32 + 1, char_idx, line);
            }
            seen += 1;
            from = byte + needle.len();
        }
    }
    panic!("{needle:?} #{occurrence} not found");
}

fn names(calls: &[CallTarget]) -> Vec<String> {
    calls
        .iter()
        .map(|c| {
            format!(
                "{} @{}:{} sites={} kind={:?}",
                c.name,
                c.location.path.display(),
                c.selection.start.line + 1,
                c.from_ranges.len(),
                c.kind
            )
        })
        .collect()
}

fn call<'a>(calls: &'a [CallTarget], name: &str) -> &'a CallTarget {
    calls
        .iter()
        .find(|c| c.name == name)
        .unwrap_or_else(|| panic!("no callee {name:?} in {:?}", names(calls)))
}

#[tokio::test]
async fn hover_definition_and_calls_against_real_clangd() {
    if !clangd_available() {
        return;
    }
    let dir = TempDir::new().expect("tempdir");
    let base = serpiff_lsp::canonical_path(dir.path());
    let root = base.join("wt");
    let data = base.join("data");
    write_project(&root, &data);
    let server = LspServer::new(clangd_config(
        &root,
        &data,
        Some(root.join("src/main.cpp")),
        true,
    ));

    let main = PathBuf::from("src/main.cpp");
    let header = PathBuf::from("include/geo/shape.h");
    let shape = PathBuf::from("src/shape.cpp");
    let scaled_call = position_of(MAIN_CPP, "scaled(2.0)", 0, 0);

    // Starting: the first file was opened at spawn, which is what makes
    // clangd report the background index (and so what ends `Starting`).
    server.ensure_started().await.expect("ensure_started");
    let ready_in = wait_for_ready(&server, Duration::from_secs(60)).await;
    eprintln!("clangd ready {ready_in:?} after the spawn (index ended)");
    // No elapsed-time assert: `clangd_config` makes the escape hatch 120
    // seconds, longer than `wait_for_ready`'s 60, so the hatch cannot fire
    // first and being Ready at all means the index's `end` made it so. (On a
    // loaded machine `begin` can arrive after the default 10 seconds, which
    // elapsed time cannot tell from the hatch: Issue #576.)

    // hover on a method call: a markdown `MarkupContent` -- the heading, the
    // doc, and the declaration in the LAST fence (` ```cpp `), whose first
    // line says where the symbol lives and which has the access specifier.
    let hover = server
        .hover(&main, scaled_call)
        .await
        .expect("hover")
        .expect("a hover for scaled");
    eprintln!("hover (method call): {:?}", hover.contents);
    assert!(hover.contents.starts_with("### instance-method `scaled`"));
    assert!(hover.contents.contains("Returns a scaled copy."));
    let last_fence = hover.contents.rfind("```cpp").expect("a cpp fence");
    assert!(
        hover.contents[last_fence..].contains("// In Shape\npublic: double scaled(double k) const"),
        "{:?}",
        hover.contents
    );

    // hover on a function declaration, a class, a field, a template, main.
    for (path, text, needle, offset, label) in [
        (&header, SHAPE_H, "clamp(", 0, "function declaration"),
        (&header, SHAPE_H, "class Shape", 6, "class"),
        (&header, SHAPE_H, "id_ = 0", 0, "field"),
        (&header, SHAPE_H, "total(const", 0, "function template"),
        (&main, MAIN_CPP, "main()", 0, "main"),
        (&main, MAIN_CPP, "sq(2.0)", 0, "variable"),
    ] {
        let position = position_of(text, needle, 0, offset);
        let hover = server.hover(path, position).await.expect("hover");
        eprintln!("hover ({label}): {:?}", hover.map(|h| h.contents));
    }

    // definition across files: a declaration in the header (the index is
    // done, so the DEFINITION in the source file comes back for a call).
    let definitions = server
        .definition(&main, scaled_call)
        .await
        .expect("definition");
    eprintln!("definition of scaled call: {definitions:?}");
    assert!(!definitions.is_empty());
    let defined_in: Vec<_> = definitions.iter().map(|d| d.path.clone()).collect();
    assert!(
        defined_in.contains(&shape) || defined_in.contains(&header),
        "{defined_in:?}"
    );

    // Calls: the outgoing calls of the DEFINITION have call sites ...
    let scaled_def = position_of(SHAPE_CPP, "scaled(double k)", 0, 0);
    let outgoing_def = server.outgoing_calls(&shape, scaled_def).await.unwrap();
    eprintln!("outgoing (definition): {:#?}", names(&outgoing_def));
    assert_eq!(call(&outgoing_def, "area").from_ranges.len(), 1);
    assert_eq!(call(&outgoing_def, "clamp").from_ranges.len(), 1);

    // ... and those of the DECLARATION in the header come from the
    // definition too (the hop), without call sites: they are positions in
    // `shape.cpp`, not in the header the caller read.
    let scaled_decl = position_of(SHAPE_H, "scaled(double k)", 0, 0);
    let outgoing_decl = server.outgoing_calls(&header, scaled_decl).await.unwrap();
    eprintln!("outgoing (declaration, hop): {:#?}", names(&outgoing_decl));
    assert_eq!(
        outgoing_decl
            .iter()
            .map(|c| c.name.clone())
            .collect::<Vec<_>>(),
        outgoing_def
            .iter()
            .map(|c| c.name.clone())
            .collect::<Vec<_>>()
    );
    // clangd 20 answers a declaration with the definition's call sites already (positions in
    // shape.cpp, not in the header): they are dropped, by the check of the item's range or by
    // the hop. The log shows which answer clangd gave (compare with `outgoing (definition)`).
    for call in &outgoing_decl {
        eprintln!(
            "declaration call {:?}: location {:?} from_ranges {:?}",
            call.name, call.location, call.from_ranges
        );
    }
    assert!(outgoing_decl.iter().all(|c| c.from_ranges.is_empty()));

    // A declaration with no definition anywhere (a pure virtual) just has
    // nothing; the hop finds no other place.
    let area_decl = position_of(SHAPE_H, "area() const = 0", 0, 0);
    let outgoing_pure = server.outgoing_calls(&header, area_decl).await.unwrap();
    eprintln!("outgoing (pure virtual): {:?}", names(&outgoing_pure));
    assert!(outgoing_pure.is_empty());

    // The standard library shows up as callees outside the worktree (an
    // absolute path); the route resolves those like Rust's or Go's.
    let label_def = position_of(SHAPE_CPP, "label() const", 0, 0);
    let outgoing_label = server.outgoing_calls(&shape, label_def).await.unwrap();
    eprintln!("outgoing (label, std): {:#?}", names(&outgoing_label));
    assert!(
        outgoing_label.iter().any(|c| c.location.path.is_absolute()),
        "{:?}",
        names(&outgoing_label)
    );

    // incoming: the same for a declaration and its definition, across files.
    let clamp_decl = position_of(SHAPE_H, "clamp(", 0, 0);
    let incoming_decl = server.incoming_calls(&header, clamp_decl).await.unwrap();
    let clamp_def = position_of(SHAPE_CPP, "clamp(int v", 0, 0);
    let incoming_def = server.incoming_calls(&shape, clamp_def).await.unwrap();
    eprintln!("incoming (declaration): {:#?}", names(&incoming_decl));
    eprintln!("incoming (definition): {:#?}", names(&incoming_def));
    let incoming_names: Vec<String> = incoming_decl.iter().map(|c| c.name.clone()).collect();
    assert!(
        incoming_names.iter().any(|n| n == "main"),
        "{incoming_names:?}"
    );
    assert!(
        incoming_names.iter().any(|n| n.ends_with("scaled")),
        "{incoming_names:?}"
    );

    // Nothing was written into the worktree: the index and the database
    // copy live in the data directory.
    assert!(!root.join(".cache").exists());
    assert!(!root.join("compile_commands.json").exists());
    assert!(
        data.join(".cache/clangd/index").is_dir(),
        "the index goes next to compile_commands.json"
    );
    server.stop().await;
}

#[tokio::test]
async fn clangd_reports_nothing_before_the_first_file_is_open() {
    if !clangd_available() {
        return;
    }
    let dir = TempDir::new().expect("tempdir");
    let base = serpiff_lsp::canonical_path(dir.path());
    let root = base.join("wt");
    let data = base.join("data");
    write_project(&root, &data);

    // Without a file opened at spawn there is no `$/progress` at all (the
    // index doesn't start), so the entry stays `Starting` until the 10 second
    // escape hatch: this is why `compile_commands::prepare` names a file.
    let mut config = clangd_config(&root, &data, None, true);
    config.ready_escape_hatch = serpiff_lsp::DEFAULT_READY_ESCAPE_HATCH;
    let server = LspServer::new(config);
    server.ensure_started().await.expect("ensure_started");
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(
        server.state(),
        LspState::Starting,
        "no begin without a didOpen, and the escape hatch is 10 seconds"
    );
    assert!(!data.join(".cache").exists(), "nothing was indexed yet");
    server.stop().await;

    // The same project with the file opened at spawn: ready by the index.
    // The escape hatch is 120 seconds here, so Ready within the 60 seconds
    // waited can only be the index's `end`, however slow the machine.
    let server = LspServer::new(clangd_config(
        &root,
        &data,
        Some(root.join("src/main.cpp")),
        true,
    ));
    server.ensure_started().await.expect("ensure_started");
    let ready_in = wait_for_ready(&server, Duration::from_secs(60)).await;
    eprintln!("ready {ready_in:?} after the spawn with the first file opened");
    server.stop().await;
}

const MATH_H: &str = "#pragma once
#ifdef __cplusplus
extern \"C\" {
#endif

/// Adds two ints.
int add(int a, int b);

/// Doubles a value. (clangd does not show a macro's doc in its hover.)
#define DOUBLE(x) ((x) + (x))

struct tally {
    int n;
};

/// A point.
struct point {
    struct tally tally;
    int y;
};

#ifdef __cplusplus
}
#endif
";

const MATH_C: &str = "#include \"util/math.h\"

static int widen(int x) { return x + 0; }

int add(int a, int b) {
    return widen(a) + b;
}
";

const MAIN_C: &str = "#include \"util/math.h\"

int main(void) {
    struct point p = {{1}, 2};
    return add(DOUBLE(p.tally.n), 2);
}
";

const TWICE_CPP: &str = "#include \"util/math.h\"

int twice(int x) {
    return add(x, x);
}
";

/// A C project (two `.c`, one `.cpp`, one `.h` with an `extern \"C\"` guard)
/// served by the same clangd, with `compile_commands.json` under `data`.
fn write_c_project(root: &Path, data: &Path) {
    std::fs::create_dir_all(root.join("include/util")).unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("include/util/math.h"), MATH_H).unwrap();
    std::fs::write(root.join("src/math.c"), MATH_C).unwrap();
    std::fs::write(root.join("src/main.c"), MAIN_C).unwrap();
    std::fs::write(root.join("src/twice.cpp"), TWICE_CPP).unwrap();
    let entries: Vec<serde_json::Value> = [
        ("main.c", "clang", "-std=c11"),
        ("math.c", "clang", "-std=c11"),
        ("twice.cpp", "clang++", "-std=c++17"),
    ]
    .iter()
    .map(|(name, compiler, standard)| {
        serde_json::json!({
            "directory": root.to_string_lossy(),
            "arguments": [
                compiler,
                standard,
                format!("-I{}", root.join("include").display()),
                "-c",
                root.join("src").join(name).to_string_lossy(),
            ],
            "file": root.join("src").join(name).to_string_lossy(),
        })
    })
    .collect();
    std::fs::create_dir_all(data).unwrap();
    std::fs::write(
        data.join("compile_commands.json"),
        serde_json::to_string_pretty(&entries).unwrap(),
    )
    .unwrap();
}

/// Issue #336: a `.c` file goes through the same clangd (`languageId`
/// `cpp`): hover, a definition in another `.c`, and the Calls of a C function
/// with callers in both a `.c` and a `.cpp`.
#[tokio::test]
async fn c_files_hover_definition_and_calls_against_real_clangd() {
    if !clangd_available() {
        return;
    }
    let dir = TempDir::new().expect("tempdir");
    let base = serpiff_lsp::canonical_path(dir.path());
    let root = base.join("wt");
    let data = base.join("data");
    write_c_project(&root, &data);
    let server = LspServer::new(clangd_config(
        &root,
        &data,
        Some(root.join("src/main.c")),
        true,
    ));

    let main = PathBuf::from("src/main.c");
    let math = PathBuf::from("src/math.c");
    let header = PathBuf::from("include/util/math.h");
    let add_call = position_of(MAIN_C, "add(DOUBLE", 0, 0);

    server.ensure_started().await.expect("ensure_started");
    wait_for_ready(&server, Duration::from_secs(60)).await;

    // hover on a call in a `.c` file: the same shape as C++ (the fence is
    // tagged `cpp` even for C).
    let hover = server
        .hover(&main, add_call)
        .await
        .expect("hover")
        .expect("a hover for add");
    eprintln!("hover (C function): {:?}", hover.contents);
    assert!(hover.contents.starts_with("### function `add`"));
    assert!(hover.contents.contains("Adds two ints."));
    assert!(hover.contents.contains("int add(int a, int b)"));

    // hover on a struct, a macro and a struct member: clangd's raw shapes
    // (the hover cleanup's C cases in `routes::hover_doc` use these).
    for (needle, heading, body, label) in [
        ("point p", "### struct `point`", "struct point {}", "struct"),
        ("DOUBLE(p", "### macro `DOUBLE`", "// Expands to", "macro"),
        (
            "tally.n",
            "### field `tally`",
            "// In struct point\npublic: struct tally tally",
            "member",
        ),
    ] {
        let hover = server
            .hover(&main, position_of(MAIN_C, needle, 0, 0))
            .await
            .expect("hover")
            .unwrap_or_else(|| panic!("a hover for the {label}"));
        eprintln!("hover (C {label}): {:?}", hover.contents);
        assert!(hover.contents.starts_with(heading), "{:?}", hover.contents);
        assert!(hover.contents.contains(body), "{:?}", hover.contents);
    }

    // definition: the call in main.c resolves to the definition in math.c.
    let definitions = server
        .definition(&main, add_call)
        .await
        .expect("definition");
    eprintln!("definition of add call: {definitions:?}");
    assert!(
        definitions.iter().any(|d| d.path == math),
        "{definitions:?}"
    );

    // incoming: callers in a `.c` and in a `.cpp`, from the header's
    // declaration and from the definition alike.
    for (path, position, label) in [
        (&header, position_of(MATH_H, "add(int", 0, 0), "declaration"),
        (&math, position_of(MATH_C, "add(int a", 0, 0), "definition"),
    ] {
        let incoming = server.incoming_calls(path, position).await.unwrap();
        eprintln!("incoming ({label}): {:#?}", names(&incoming));
        let callers: Vec<String> = incoming.iter().map(|c| c.name.clone()).collect();
        assert!(callers.iter().any(|n| n == "main"), "{label}: {callers:?}");
        assert!(callers.iter().any(|n| n == "twice"), "{label}: {callers:?}");
    }

    // outgoing: the `static` helper, with its one call site.
    let add_def = position_of(MATH_C, "add(int a", 0, 0);
    let outgoing = server.outgoing_calls(&math, add_def).await.unwrap();
    eprintln!("outgoing (add): {:#?}", names(&outgoing));
    assert_eq!(call(&outgoing, "widen").from_ranges.len(), 1);
    server.stop().await;
}

/// Issue #1302, docs/design.md §72 "ヘッダーを指す答えの聞き直し": with the
/// source left out of `compile_commands.json` the index has no definition, so
/// `definition` answers the header's declaration; `open_and_settle` on the
/// source (`didOpen` and a waited-for `documentSymbol`) makes the same request
/// answer the source's definition.
#[tokio::test]
async fn definition_reaches_the_source_after_open_and_settle() {
    if !clangd_available() {
        return;
    }
    const LIB_HPP: &str = "#pragma once\nint modified(int x);\n";
    const LIB_CPP: &str = "#include \"lib.hpp\"\nint modified(int x) {\n    return x + 1;\n}\n";
    const CALLER_CPP: &str = "#include \"lib.hpp\"\nint caller() {\n    return modified(1);\n}\n";
    let dir = TempDir::new().expect("tempdir");
    let base = serpiff_lsp::canonical_path(dir.path());
    let root = base.join("wt");
    let data = base.join("data");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(root.join("lib.hpp"), LIB_HPP).unwrap();
    std::fs::write(root.join("lib.cpp"), LIB_CPP).unwrap();
    std::fs::write(root.join("caller.cpp"), CALLER_CPP).unwrap();
    // Only the caller is a translation unit: the index never sees lib.cpp.
    let entries = serde_json::json!([{
        "directory": root.to_string_lossy(),
        "arguments": ["clang++", "-std=c++17", "-c", root.join("caller.cpp").to_string_lossy()],
        "file": root.join("caller.cpp").to_string_lossy(),
    }]);
    std::fs::write(
        data.join("compile_commands.json"),
        serde_json::to_string_pretty(&entries).unwrap(),
    )
    .unwrap();
    let server = LspServer::new(clangd_config(
        &root,
        &data,
        Some(root.join("caller.cpp")),
        false,
    ));
    server.ensure_started().await.expect("ensure_started");
    wait_for_ready(&server, Duration::from_secs(60)).await;

    let caller = PathBuf::from("caller.cpp");
    let call = position_of(CALLER_CPP, "modified(1)", 0, 0);
    let before = server.definition(&caller, call).await.expect("definition");
    eprintln!("before: {before:?}");
    assert!(!before.is_empty(), "no answer at all");
    assert!(
        before.iter().all(|l| l.path == Path::new("lib.hpp")),
        "{before:?}"
    );

    server
        .open_and_settle(Path::new("lib.cpp"))
        .await
        .expect("open_and_settle");
    let after = server.definition(&caller, call).await.expect("definition");
    eprintln!("after: {after:?}");
    assert!(
        after.iter().any(|l| l.path == Path::new("lib.cpp")),
        "{after:?}"
    );
    // Opening it again is cheap and harmless.
    server
        .open_and_settle(Path::new("lib.cpp"))
        .await
        .expect("open_and_settle again");
    server.stop().await;
}
