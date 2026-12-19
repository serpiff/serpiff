//! Integration tests against a real `ty server` (docs/design.md §8 "Python",
//! Issue #333), mirroring `gopls.rs` / `tsc.rs`.
//!
//! Not `#[ignore]`, same rule as the other language servers' tests
//! (docs/design.md §1): they run wherever `ty` can be found and skip with an
//! `eprintln!` everywhere else. `ty` is looked for on `PATH`, then in uv's
//! tool bin directory (`UV_TOOL_BIN_DIR`, `XDG_BIN_HOME`, `$XDG_DATA_HOME/../bin`, `~/.local/bin` —
//! `core::lsp::install`'s `uv_tool_bin_dir`), where `uv tool install ty` puts it.
//!
//! ty needs no `didOpen`, no readiness signal and no `workspaceFolders`: a
//! tiny package under a tempdir is answered from the first request on.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serpiff_lsp::{LspConfig, LspServer, LspState};
use tempfile::TempDir;

/// The `ty` command to run, or `None` (with a note on stderr) to skip the
/// test.
fn ty_command() -> Option<String> {
    if serpiff_lsp::command_is_on_path("ty") {
        return Some("ty".to_string());
    }
    // uv's order; a relative XDG value is ignored.
    let absolute = |key: &str| {
        std::env::var_os(key)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    let bin = std::env::var_os("UV_TOOL_BIN_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| absolute("XDG_BIN_HOME"))
        .or_else(|| absolute("XDG_DATA_HOME").map(|dir| dir.join("..").join("bin")))
        .or_else(|| {
            let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
            std::env::var_os(home)
                .filter(|v| !v.is_empty())
                .map(|home| PathBuf::from(home).join(".local").join("bin"))
        })?;
    let candidate = bin.join(if cfg!(windows) { "ty.exe" } else { "ty" });
    if candidate.is_file() {
        Some(candidate.to_string_lossy().into_owned())
    } else {
        eprintln!("skipping ty integration test: `ty` not found on PATH or in {bin:?}");
        None
    }
}

/// A small package: `pkg/core.py` defines a class with a method, a function
/// that calls into `os.path` / `json`, and an `@overload`ed function;
/// `pkg/app.py` imports from it and calls all of them.
fn write_fixture_package(dir: &Path) {
    std::fs::create_dir_all(dir.join("pkg")).unwrap();
    std::fs::write(dir.join("pkg/__init__.py"), "").unwrap();
    std::fs::write(
        dir.join("pkg/core.py"),
        r#""""Core helpers."""
import json
import os.path
from typing import overload


class Greeter:
    """Greets people."""

    def __init__(self, name: str) -> None:
        self.name = name

    def greet(self, other: str) -> str:
        """Say hello.

        Args:
            other: who to greet.
        """
        return helper(self.name) + other


def helper(name: str) -> str:
    """Return a decorated name."""
    return os.path.join("x", name) + json.dumps({})


@overload
def conv(x: int) -> int: ...
@overload
def conv(x: str) -> str: ...
def conv(x):
    return x
"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("pkg/app.py"),
        r#"from pkg.core import Greeter, helper, conv


def run() -> str:
    g = Greeter("a")
    conv(1)
    conv("s")
    return g.greet(helper("b"))


if __name__ == "__main__":
    run()
"#,
    )
    .unwrap();
}

fn server_for(root: &Path, command: &str) -> LspServer {
    let mut config = LspConfig::new(root.to_path_buf());
    config.command = command.to_string();
    config.args = vec!["server".to_string()];
    config.remove_env = vec!["VIRTUAL_ENV".to_string(), "CONDA_PREFIX".to_string()];
    config.initialize_timeout = Duration::from_secs(30);
    LspServer::new(config)
}

/// The position of the `n`-th (0-based) occurrence of `needle` in `text`,
/// moved `inside` chars into it, as the (1-based line, UTF-16) position the
/// server API takes.
fn position_of(text: &str, needle: &str, n: usize, inside: usize) -> serpiff_lsp::Position {
    let mut seen = 0;
    for (index, line) in text.lines().enumerate() {
        let mut from = 0;
        while let Some(found) = line[from..].find(needle) {
            let column = line[..from + found].chars().count() + inside;
            if seen == n {
                return serpiff_lsp::position_from_char(index as u32 + 1, column, line);
            }
            seen += 1;
            from += found + needle.len();
        }
    }
    panic!("{needle:?} #{n} not found");
}

fn read(root: &Path, rel: &str) -> String {
    std::fs::read_to_string(root.join(rel)).unwrap()
}

#[tokio::test]
async fn hover_definition_and_calls_against_real_ty() {
    let Some(command) = ty_command() else {
        return;
    };
    let dir = TempDir::new().expect("tempdir");
    write_fixture_package(dir.path());
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let server = server_for(&root, &command);
    assert_eq!(server.state(), LspState::Off);

    let core = read(&root, "pkg/core.py");
    let app = read(&root, "pkg/app.py");
    let core_path = Path::new("pkg/core.py");
    let app_path = Path::new("pkg/app.py");

    // hover: a function at its definition (a ```python fence + doc).
    let hover = match server
        .hover(core_path, position_of(&core, "def helper", 0, 4))
        .await
    {
        Ok(hover) => hover.expect("hover for helper"),
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping ty integration test: ty could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable ty: {e}"),
    };
    assert_eq!(server.state(), LspState::Ready);
    assert!(
        hover
            .contents
            .starts_with("```python\ndef helper(name: str) -> str\n```"),
        "{:?}",
        hover.contents
    );
    assert!(hover.contents.contains("Return a decorated name."));

    // hover: a method call (`g.greet`), with its Google-style doc.
    let hover = server
        .hover(app_path, position_of(&app, "g.greet", 0, 2))
        .await
        .expect("hover")
        .expect("hover for greet");
    assert!(
        hover
            .contents
            .starts_with("```python\nbound method Greeter.greet(other: str) -> str\n```"),
        "{:?}",
        hover.contents
    );
    assert!(
        hover.contents.contains("## Arguments"),
        "{:?}",
        hover.contents
    );

    // hover: a module comes as an ```xml fence with `<module 'json'>`.
    let hover = server
        .hover(core_path, position_of(&core, "import json", 0, 8))
        .await
        .expect("hover")
        .expect("hover for json");
    assert!(
        hover.contents.starts_with("```xml\n<module 'json'>\n```"),
        "{:?}",
        hover.contents
    );

    // hover: a class at its definition is `<class 'Greeter'>` too.
    let hover = server
        .hover(core_path, position_of(&core, "class Greeter", 0, 6))
        .await
        .expect("hover")
        .expect("hover for Greeter");
    assert!(
        hover.contents.starts_with("```xml\n<class 'Greeter'>\n```"),
        "{:?}",
        hover.contents
    );

    // definition: `helper` in app.py lands on its `def` in pkg/core.py.
    let definitions = server
        .definition(app_path, position_of(&app, "helper(\"b\")", 0, 1))
        .await
        .expect("definition");
    assert_eq!(definitions.len(), 1, "{definitions:?}");
    assert_eq!(definitions[0].path, Path::new("pkg/core.py"));
    assert_eq!(
        definitions[0].range.start.line, 21,
        "0-based line of `def helper`"
    );

    // outgoing from `run`: the class, the method, the function, and the
    // overloaded `conv` (one element per overload, all with the same call
    // sites — the server folds them, §8 "Python" → "Calls").
    let outgoing = server
        .outgoing_calls(app_path, position_of(&app, "def run", 0, 4))
        .await
        .expect("outgoing_calls");
    for name in ["Greeter", "greet", "helper", "conv"] {
        assert!(
            outgoing.iter().any(|c| c.name == name),
            "expected an outgoing call to {name}, got {outgoing:?}"
        );
    }
    assert!(
        outgoing.iter().all(|c| !c.name.contains('(')),
        "ty names carry no arguments: {outgoing:?}"
    );
    let greet = outgoing.iter().find(|c| c.name == "greet").unwrap();
    assert_eq!(greet.location.path, Path::new("pkg/core.py"));
    assert!(!greet.from_ranges.is_empty());
    let convs: Vec<_> = outgoing.iter().filter(|c| c.name == "conv").collect();
    eprintln!(
        "ty reports {} elements for the overloaded `conv`",
        convs.len()
    );
    assert!(
        convs.iter().all(|c| c.from_ranges == convs[0].from_ranges),
        "overload elements share their call sites: {convs:?}"
    );

    // outgoing from a method (`greet` calls the function `helper`).
    let outgoing = server
        .outgoing_calls(core_path, position_of(&core, "def greet", 0, 4))
        .await
        .expect("outgoing_calls of a method");
    assert!(
        outgoing
            .iter()
            .any(|c| c.name == "helper" && c.location.path == Path::new("pkg/core.py")),
        "{outgoing:?}"
    );

    // outgoing from `helper`: the standard library lives outside the root
    // (typeshed under ty's cache), so its paths are absolute; `os.path.join`
    // comes once per overload.
    let outgoing = server
        .outgoing_calls(core_path, position_of(&core, "def helper", 0, 4))
        .await
        .expect("outgoing_calls of helper");
    let join: Vec<_> = outgoing.iter().filter(|c| c.name == "join").collect();
    assert!(!join.is_empty(), "{outgoing:?}");
    assert!(
        join.iter().all(|c| c.location.path.is_absolute()),
        "{join:?}"
    );
    assert!(outgoing.iter().any(|c| c.name == "dumps"), "{outgoing:?}");

    // incoming to `helper`: its callers in both files, including a method.
    let incoming = server
        .incoming_calls(core_path, position_of(&core, "def helper", 0, 4))
        .await
        .expect("incoming_calls");
    assert!(
        incoming
            .iter()
            .any(|c| c.name == "greet" && c.location.path == Path::new("pkg/core.py")),
        "{incoming:?}"
    );
    assert!(
        incoming
            .iter()
            .any(|c| c.name == "run" && c.location.path == Path::new("pkg/app.py")),
        "{incoming:?}"
    );

    // incoming to `run`: the module-level call is reported as the module
    // itself (kind Module, named after the file), which the server's
    // `split_file_callers` turns into the declaration unit around the call.
    let incoming = server
        .incoming_calls(app_path, position_of(&app, "def run", 0, 4))
        .await
        .expect("incoming_calls of run");
    let module_caller = incoming
        .iter()
        .find(|c| c.location.path == Path::new("pkg/app.py"))
        .unwrap_or_else(|| panic!("expected the module-level caller in app.py: {incoming:?}"));
    assert!(module_caller.kind.is_file_like(), "{module_caller:?}");
    assert_eq!(
        module_caller.from_ranges[0].start.line, 11,
        "0-based line of `run()`"
    );

    server.stop().await;
}

/// A fake "original repository" `.venv` (a `pyvenv.cfg` and one package in
/// `site-packages`) is only found through `initializationOptions`, for a
/// worktree that has no `.venv` of its own (docs/design.md §8 "Python" →
/// "起動の設定").
#[tokio::test]
async fn the_original_repository_venv_resolves_third_party_imports_only_when_passed() {
    let Some(command) = ty_command() else {
        return;
    };
    let origin_dir = TempDir::new().expect("tempdir");
    let worktree_dir = TempDir::new().expect("tempdir");
    let origin = origin_dir.path().canonicalize().unwrap();
    let worktree = worktree_dir.path().canonicalize().unwrap();

    let venv = origin.join(".venv");
    let package = venv.join("lib/python3.12/site-packages/thirdparty");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(
        venv.join("pyvenv.cfg"),
        "home = /usr/bin\nversion = 3.12.0\n",
    )
    .unwrap();
    std::fs::write(
        package.join("__init__.py"),
        "def third(x: int) -> str:\n    return str(x)\n",
    )
    .unwrap();
    let source = "import thirdparty\n\nthirdparty.third(1)\n";
    std::fs::write(worktree.join("use.py"), source).unwrap();
    let use_path = Path::new("use.py");
    let at_third = position_of(source, "third(1)", 0, 1);

    // Without the option the import is unresolved.
    let plain = server_for(&worktree, &command);
    let hover = match plain.hover(use_path, at_third).await {
        Ok(hover) => hover,
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!("skipping ty integration test: ty could not be started: {reason}");
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable ty: {e}"),
    };
    assert!(
        hover.is_none_or(|h| h.contents.contains("Unknown")),
        "the import must not resolve without the venv"
    );
    plain.stop().await;

    // With the option (the same JSON `core::lsp` builds) it resolves.
    let mut config = LspConfig::new(worktree.clone());
    config.command = command.clone();
    config.args = vec!["server".to_string()];
    config.initialization_options = Some(serde_json::json!({
        "configuration": {"environment": {"python": venv.to_string_lossy()}},
    }));
    let server = LspServer::new(config);
    let hover = server
        .hover(use_path, at_third)
        .await
        .expect("hover")
        .expect("hover for third");
    assert!(
        hover.contents.contains("def third(x: int) -> str"),
        "{:?}",
        hover.contents
    );
    let definitions = server
        .definition(use_path, at_third)
        .await
        .expect("definition");
    assert_eq!(definitions.len(), 1, "{definitions:?}");
    assert!(
        definitions[0].path.is_absolute()
            && definitions[0].path.ends_with("thirdparty/__init__.py"),
        "{definitions:?}"
    );
    server.stop().await;
}
