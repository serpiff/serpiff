//! Integration tests against a real `perl-lsp` (docs/design.md §8 "Perl",
//! Issue #423), mirroring `ty.rs`.
//!
//! Not `#[ignore]`, same rule as the other language servers' tests
//! (docs/design.md §1): they run wherever `perl-lsp` can be found and skip
//! with an `eprintln!` everywhere else. `perl-lsp` is looked for on `PATH`,
//! then in cargo's bin directory (`$CARGO_HOME/bin`, `~/.cargo/bin`), where
//! `cargo install --locked perl-lsp` puts it.
//!
//! perl-lsp needs `didOpen` (`languageId: "perl"`) before it answers anything,
//! and gives no readiness signal: `initialize` returning is ready. The
//! expectations below were measured against perl-lsp 0.7.0.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serpiff_lsp::{LspConfig, LspServer, LspState};
use tempfile::TempDir;

/// The `perl-lsp` command to run, or `None` (with a note on stderr) to skip
/// the test.
fn perl_lsp_command() -> Option<String> {
    if serpiff_lsp::command_is_on_path("perl-lsp") {
        return Some("perl-lsp".to_string());
    }
    let Some(bin) = std::env::var_os("CARGO_HOME")
        .filter(|v| !v.is_empty())
        .map(|home| PathBuf::from(home).join("bin"))
        .or_else(|| {
            let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
            std::env::var_os(home)
                .filter(|v| !v.is_empty())
                .map(|home| PathBuf::from(home).join(".cargo").join("bin"))
        })
    else {
        eprintln!(
            "skipping perl-lsp integration test: `perl-lsp` not on PATH and neither CARGO_HOME nor HOME is set"
        );
        return None;
    };
    let candidate = bin.join(if cfg!(windows) {
        "perl-lsp.exe"
    } else {
        "perl-lsp"
    });
    if candidate.is_file() {
        Some(candidate.to_string_lossy().into_owned())
    } else {
        eprintln!("skipping perl-lsp integration test: `perl-lsp` not found on PATH or in {bin:?}");
        None
    }
}

/// A small project: two modules under `lib/` and a script that uses both.
fn write_fixture_project(dir: &Path) {
    std::fs::create_dir_all(dir.join("lib/My")).unwrap();
    std::fs::write(
        dir.join("lib/My/Util.pm"),
        r#"package My::Util;
use strict;
use warnings;

# Wraps a name in brackets.
sub decorate {
    my ($name) = @_;
    return "[$name]";
}

1;
"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("lib/My/Greeter.pm"),
        r#"package My::Greeter;
use strict;
use warnings;
use feature 'signatures';
use My::Util;

sub new ($class, $name) {
    return bless { name => $name }, $class;
}

# Says hello to someone.
sub greet ($self, $other) {
    return My::Util::decorate($self->{name}) . $other;
}

1;
"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("app.pl"),
        r#"use strict;
use warnings;
use lib 'lib';
use My::Greeter;
use My::Util;

sub run {
    my $g = My::Greeter->new("a");
    print $g->greet(My::Util::decorate("b"));
}

run() unless caller;
"#,
    )
    .unwrap();
}

/// `cache` is where perl-lsp keeps its module cache: it reads
/// `$XDG_CACHE_HOME/perl-lsp` (else `~/.cache/perl-lsp`), so pointing it into
/// a tempdir keeps every run from leaving a cache behind.
fn server_for(root: &Path, command: &str, cache: &Path) -> LspServer {
    let mut config = LspConfig::new(root.to_path_buf());
    config.command = command.to_string();
    config.remove_env = vec!["PERL5OPT".to_string(), "PERL_USE_UNSAFE_INC".to_string()];
    config.extra_env = vec![(
        "XDG_CACHE_HOME".to_string(),
        cache.to_string_lossy().into_owned(),
    )];
    config.open_documents_language_id = Some("perl".to_string());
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
async fn hover_definition_and_calls_against_real_perl_lsp() {
    let Some(command) = perl_lsp_command() else {
        return;
    };
    let dir = TempDir::new().expect("tempdir");
    write_fixture_project(dir.path());
    let root = dir.path().canonicalize().expect("canonicalize tempdir");
    let cache_dir = TempDir::new().expect("tempdir");
    let server = server_for(&root, &command, cache_dir.path());
    assert_eq!(server.state(), LspState::Off);

    let greeter = read(&root, "lib/My/Greeter.pm");
    let util = read(&root, "lib/My/Util.pm");
    let app = read(&root, "app.pl");
    let greeter_path = Path::new("lib/My/Greeter.pm");
    let util_path = Path::new("lib/My/Util.pm");
    let app_path = Path::new("app.pl");

    let hover = match server
        .hover(app_path, position_of(&app, "g->greet", 0, 3))
        .await
    {
        Ok(hover) => hover,
        Err(serpiff_lsp::Error::Unavailable(reason)) => {
            eprintln!(
                "skipping perl-lsp integration test: perl-lsp could not be started: {reason}"
            );
            return;
        }
        Err(e) => panic!("unexpected error from a resolvable perl-lsp: {e}"),
    };
    assert_eq!(server.state(), LspState::Ready);
    let hover = hover.expect("hover for greet");
    assert!(
        hover
            .contents
            .starts_with("```perl\nsub greet($self, $other)\n```"),
        "{:?}",
        hover.contents
    );
    assert!(
        hover.contents.contains("Says hello to someone."),
        "{:?}",
        hover.contents
    );

    // hover: a sub without a signature written out (inferred from
    // `my (...) = @_`; here only its `sub` line), with its package and doc.
    let hover = server
        .hover(util_path, position_of(&util, "sub decorate", 0, 5))
        .await
        .expect("hover")
        .expect("hover for decorate");
    assert!(
        hover.contents.starts_with("```perl\nsub decorate"),
        "{:?}",
        hover.contents
    );
    assert!(hover.contents.contains("*package My::Util*"));
    assert!(hover.contents.contains("Wraps a name in brackets."));

    // hover: a built-in function gets no hover worth showing: perl-lsp
    // answers `null` (measured, 0.7.0 with this perl) or, without a
    // `perlfunc.pod` to read, one `*from perlfunc.pod (…)*` line, which
    // serpiff's hover cleanup treats as no hover.
    for (needle, path, text) in [
        ("print $g", app_path, &app),
        ("caller", app_path, &app),
        ("bless", greeter_path, &greeter),
    ] {
        let hover = server
            .hover(path, position_of(text, needle, 0, 2))
            .await
            .expect("hover");
        assert!(
            hover.is_none_or(|h| {
                let text = h.contents.trim();
                text.starts_with("*from perlfunc.pod (") && !text.contains('\n')
            }),
            "built-in {needle:?} must have no hover"
        );
    }

    // definition: `decorate` in app.pl lands on its `sub` line in Util.pm
    // (a location of zero width at column 0).
    let definitions = server
        .definition(app_path, position_of(&app, "decorate(\"b\")", 0, 2))
        .await
        .expect("definition");
    assert_eq!(definitions.len(), 1, "{definitions:?}");
    assert_eq!(definitions[0].path, Path::new("lib/My/Util.pm"));
    assert_eq!(
        definitions[0].range.start.line, 5,
        "0-based line of `sub decorate`"
    );

    // outgoing from `run`: a class method, an instance method and a function
    // in another package; names carry no arguments and every call has its
    // call site.
    let outgoing = server
        .outgoing_calls(app_path, position_of(&app, "sub run", 0, 4))
        .await
        .expect("outgoing_calls of run");
    for (name, path) in [
        ("new", "lib/My/Greeter.pm"),
        ("greet", "lib/My/Greeter.pm"),
        ("decorate", "lib/My/Util.pm"),
    ] {
        let call = outgoing
            .iter()
            .find(|c| c.name == name)
            .unwrap_or_else(|| panic!("expected an outgoing call to {name}, got {outgoing:?}"));
        assert_eq!(call.location.path, Path::new(path), "{call:?}");
        assert!(!call.from_ranges.is_empty(), "{call:?}");
    }
    assert!(
        outgoing.iter().all(|c| !c.name.contains('(')),
        "{outgoing:?}"
    );

    // outgoing from a method in a module.
    let outgoing = server
        .outgoing_calls(greeter_path, position_of(&greeter, "sub greet", 0, 4))
        .await
        .expect("outgoing_calls of greet");
    assert!(
        outgoing
            .iter()
            .any(|c| c.name == "decorate" && c.location.path == Path::new("lib/My/Util.pm")),
        "{outgoing:?}"
    );

    // incoming to `decorate`: callers in both files, found although only
    // Util.pm was asked about (perl-lsp indexes the rest itself).
    let incoming = server
        .incoming_calls(util_path, position_of(&util, "sub decorate", 0, 4))
        .await
        .expect("incoming_calls");
    assert!(
        incoming
            .iter()
            .any(|c| c.name == "run" && c.location.path == Path::new("app.pl")),
        "{incoming:?}"
    );
    assert!(
        incoming
            .iter()
            .any(|c| c.name == "greet" && c.location.path == Path::new("lib/My/Greeter.pm")),
        "{incoming:?}"
    );

    // incoming to `run`: its only call is at the top level of app.pl
    // (`run() unless caller;`), which perl-lsp does not report (§8 "Perl" →
    // "割り切り").
    let incoming = server
        .incoming_calls(app_path, position_of(&app, "sub run", 0, 4))
        .await
        .expect("incoming_calls of run");
    assert!(incoming.is_empty(), "{incoming:?}");

    server.stop().await;
}
