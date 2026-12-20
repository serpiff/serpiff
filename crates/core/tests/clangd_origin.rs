//! Integration test against a real `clangd` (Issue #334, docs/design.md §8
//! "C++" rule cc-b): a managed worktree with no compilation database of its
//! own uses the original repository's, with the repository's paths rewritten
//! to the worktree's. The database is in Meson's form (`directory` is the
//! build directory, `file` and `-I` are relative), the worst case: clangd must
//! read the WORKTREE's sources and headers, not the original repository's.
//!
//! This checks what clangd reads, not that the input file token of `command`
//! (`-c ../src/a.cpp`) agrees with `file`: clangd takes the input from `file`,
//! so a disagreement would not show here. The unit test
//! `a_relative_file_is_made_absolute_against_its_directory_before_rewriting`
//! in `core::lsp::compile_commands` guards that.
//!
//! Skips (with a note on stderr) where `clangd --version` doesn't run.

use std::path::Path;
use std::time::{Duration, Instant};

use serpiff_core::config::LspServerConfig;
use serpiff_core::lsp::LspLanguage;
use serpiff_core::lsp::{LspManager, LspManagerConfig};
use serpiff_core::store::{RepoId, SessionId};
use serpiff_lsp::{LspState, Position};
use tempfile::TempDir;

fn clangd_available() -> bool {
    let is_shim = serpiff_lsp::find_command("clangd")
        .is_some_and(|path| path.parent() == Some(Path::new("/usr/bin")));
    if cfg!(target_os = "macos") && is_shim {
        let has_developer_dir = std::process::Command::new("xcode-select")
            .arg("-p")
            .output()
            .is_ok_and(|output| output.status.success());
        if !has_developer_dir {
            eprintln!("skipping clangd cc-b test: `xcode-select -p` failed");
            return false;
        }
    }
    match std::process::Command::new("clangd")
        .arg("--version")
        .output()
    {
        Ok(output) if output.status.success() => true,
        _ => {
            eprintln!("skipping clangd cc-b test: `clangd` not runnable");
            false
        }
    }
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn server_config(command: &str) -> LspServerConfig {
    LspServerConfig {
        command: command.to_string(),
        args: Vec::new(),
        enabled: true,
        max_servers: 1,
    }
}

#[tokio::test]
async fn clangd_reads_the_worktree_through_the_original_repositorys_database() {
    if !clangd_available() {
        return;
    }
    let dir = TempDir::new().unwrap();
    let base = serpiff_lsp::canonical_path(dir.path());
    let origin = base.join("repo");
    let worktree = base.join("wt");
    let data = base.join("data");

    // The original repository: its sources define `origin_only` and its
    // header says "original header doc".
    write(
        &origin.join("src/a.cpp"),
        "#include \"x.h\"\nint origin_only() { return 1; }\nint main() { return origin_only() + hdr(); }\n",
    );
    write(
        &origin.join("include/x.h"),
        "/// original header doc\ninline int hdr() { return 3; }\n",
    );
    write(
        &origin.join("build/compile_commands.json"),
        &serde_json::json!([{
            "directory": origin.join("build").to_string_lossy(),
            "file": "../src/a.cpp",
            "command": "clang++ -std=c++17 -I../include -c ../src/a.cpp -o a.o",
        }])
        .to_string(),
    );
    // The PR's worktree: the same files, changed.
    let a_text = "#include \"x.h\"\nint worktree_only() { return 2; }\nint main() { return worktree_only() + hdr(); }\n";
    write(&worktree.join("src/a.cpp"), a_text);
    write(
        &worktree.join("include/x.h"),
        "/// worktree header doc\ninline int hdr() { return 3; }\n",
    );

    let manager = LspManager::new(LspManagerConfig {
        enabled: true,
        go: server_config("gopls"),
        typescript: server_config("tsc"),
        rust: server_config("rust-analyzer"),
        kotlin: server_config("kotlin-lsp"),
        swift: server_config("sourcekit-lsp"),
        java: server_config("jdtls"),
        csharp: server_config("roslyn-language-server"),
        python: server_config("ty"),
        cpp: server_config("clangd"),
        perl: server_config("perl-lsp"),
        cargo_target_root: base.join("unused-cargo"),
        kotlin_system_path_root: base.join("unused-kotlin"),
        swiftpm_scratch_root: base.join("unused-swiftpm"),
        jdtls_data_root: base.join("unused-jdtls"),
        roslyn_artifacts_root: base.join("unused-csharp"),
        clangd_data_root: data.clone(),
        xcode_data_root: base.join("unused-xcode"),
        lsp_orphans_root: data.join("lsp-orphans"),
    });
    let server = manager
        .get_with_origin_repo(
            SessionId(1),
            serpiff_core::lsp::LspScope::Head,
            &worktree,
            LspLanguage::Cpp,
            RepoId(1),
            Some(&origin),
        )
        .await;
    server.ensure_started().await.expect("started");
    let started = Instant::now();
    while server.state() != LspState::Ready {
        assert_ne!(server.state(), LspState::Failed, "{:?}", server.failure());
        assert!(started.elapsed() < Duration::from_secs(60), "not ready");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // The database copy points at the worktree (and keeps the build directory).
    // Read as JSON: a Windows path is written with its `\` escaped in the text.
    let copied: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(data.join("1/compile_commands.json")).unwrap(),
    )
    .unwrap();
    let file = copied[0]["file"].as_str().unwrap();
    assert!(Path::new(file).starts_with(&worktree), "{copied}");

    // A symbol that exists only in the worktree's source resolves, and so
    // does the worktree's header (its doc, not the original's).
    let line = |needle: &str| {
        let (index, text) = a_text
            .lines()
            .enumerate()
            .find(|(_, l)| l.contains(needle))
            .unwrap();
        Position {
            line: index as u32,
            character: text.find(needle).unwrap() as u32,
        }
    };
    let path = Path::new("src/a.cpp");
    let hover = server
        .hover(path, line("worktree_only() + "))
        .await
        .unwrap()
        .expect("a hover for a symbol only the worktree has");
    eprintln!("hover: {:?}", hover.contents);
    assert!(
        hover.contents.contains("worktree_only"),
        "{}",
        hover.contents
    );
    let header = server
        .hover(path, line("hdr()"))
        .await
        .unwrap()
        .expect("a hover for hdr");
    eprintln!("hover (header): {:?}", header.contents);
    assert!(
        header.contents.contains("worktree header doc"),
        "{}",
        header.contents
    );
    assert!(!header.contents.contains("original header doc"));
    manager.stop(SessionId(1)).await;
    assert!(
        !data.join("1").exists(),
        "the data directory goes with the session"
    );
}
