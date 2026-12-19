//! Integration test against a real `jdtls` (Issue #269, docs/design.md §8
//! "Java").
//!
//! Not `#[ignore]`: per docs/design.md §1 "共通ルール（Rust）" ("開発機で
//! 通ること" is the standard), same as the other language-server tests —
//! this skips gracefully (with an `eprintln!`, not a silent pass) wherever
//! `jdtls --help` doesn't run.
//!
//! The launch settings mirror `core::lsp::LspManager`'s Java ones: the JVM
//! property and `-data <dir>` (both outside the worktree),
//! `initializationOptions` with the auto build off, `didOpen` before the
//! first request into a file, `window.workDoneProgress` (so jdtls reports its
//! `Searching...`), and `language/status`'s `ServiceReady` followed by the end
//! of any `Searching...` as the readiness signal (Issue #317). The Maven
//! test's offline import setting is the one difference from those (test only;
//! serpiff itself doesn't set it).
//!
//! The first test's fixture has no build file (no network, no Maven / Gradle
//! import): jdtls treats the sources as an invisible project, which resolves
//! across files thanks to `didOpen`, and sends no `Searching...`, so it is
//! ready after the 2-second wait that follows `ServiceReady`.
//!
//! The incoming-calls test (Issue #324) uses a Maven fixture instead (a
//! `pom.xml` with no dependency and no plugin): in an invisible project
//! `callHierarchy/incomingCalls` misses callers (e.g. 10 of the 12 caller
//! elements of `greet(String)` and none of the others), so the callers need
//! the Maven import. The import runs offline (`java.import.maven.offline.enabled`, so
//! the test needs no network) and so works only where `~/.m2` already holds
//! Maven's default plugins; elsewhere the callers come back empty and the test
//! skips itself with an `eprintln!`. Indexing can take minutes under load,
//! hence the long readiness wait there.

use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::json;
use serpiff_lsp::{LspConfig, LspServer, LspState, Position, ReadinessSignal, SymbolKind};
use tempfile::TempDir;

fn jdtls_available() -> bool {
    match std::process::Command::new("jdtls").arg("--help").output() {
        Ok(output) if output.status.success() => true,
        Ok(output) => {
            eprintln!(
                "skipping jdtls integration test: `jdtls --help` exited with {}",
                output.status
            );
            false
        }
        Err(e) => {
            eprintln!("skipping jdtls integration test: `jdtls` not runnable: {e}");
            false
        }
    }
}

const GREETER_JAVA: &str = "package demo;

/** Greets someone. */
public class Greeter {
    private final String prefix;

    /** Creates a greeter. */
    public Greeter(String prefix) {
        this.prefix = prefix;
    }

    /** Greets by name. */
    public String greet(String name) {
        return prefix + name;
    }
}
";

const PLAIN_JAVA: &str = "package demo;

/** A class with no explicit constructor. */
public class Plain {
    public int x;
}
";

const POINT_JAVA: &str = "package demo;

/** A record. */
public record Point(int x, int y) {}
";

const APP_JAVA: &str = "package demo;

public class App {
    public static void main(String[] args) {
        Greeter g = new Greeter(\"Hi, \");
        System.out.println(g.greet(\"a\"));
        System.out.println(g.greet(\"b\"));
        Plain p = new Plain();
        Point pt = new Point(1, 2);
        Range r = new Range(1, 2);
        System.out.println(pt.x() + p.x);
    }
}
";

const RANGE_JAVA: &str = "package demo;

/** A record with a compact constructor. */
public record Range(int lo, int hi) {
    public Range {
        if (lo > hi) {
            throw new IllegalArgumentException();
        }
    }
}
";

const SOURCE_DIR: &str = "src/main/java/demo";

const MAVEN_POM_XML: &str = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>demo</artifactId><version>1.0</version>
  <properties><maven.compiler.release>21</maven.compiler.release></properties>
</project>
"#;

const MVN_GREETER_JAVA: &str = r#"package demo;

public class Greeter {
    private final String prefix;

    public Greeter(String prefix) {
        this.prefix = prefix;
    }

    public String greet(String name) {
        return prefix + name;
    }

    public String greet(String name, int times) {
        return greet(name).repeat(times);
    }

    public static <T> T id(T value) {
        return value;
    }
}
"#;

const MVN_UTIL_JAVA: &str = r#"package demo;

public final class Util {
    private Util() {}

    public static int twice(int x) {
        return x * 2;
    }
}
"#;

const MVN_APP_JAVA: &str = r#"package demo;

import java.util.List;
import java.util.function.Function;

public class App {
    static final int N = Util.twice(1);

    static {
        System.out.println(Util.twice(2));
    }

    private final String field = new Greeter("f").greet("x");

    {
        System.out.println(Util.twice(3));
    }

    public App() {
        new Greeter("c").greet("ctor");
    }

    public static void main(String[] args) {
        Greeter g = new Greeter("Hi, ");
        g.greet("main");
        g.greet("main", 2);
        Runnable r = () -> g.greet("lambda");
        r.run();
        List.of("a").forEach(s -> g.greet(s));
        Function<String, String> ref = g::greet;
        new Runnable() {
            @Override
            public void run() {
                g.greet("anon");
            }
        }.run();
        Greeter.id(Util.twice(4));
    }

    static class Inner {
        void call() {
            new Greeter("i").greet("inner");
        }
    }
}
"#;

const MVN_KIND_JAVA: &str = r#"package demo;

public enum Kind {
    A(Util.twice(5)),
    B(0) {
        @Override
        String label() {
            return new Greeter("e").greet("B");
        }
    };

    private final int n;

    Kind(int n) {
        this.n = n;
    }

    String label() {
        return "k";
    }
}
"#;

const MVN_SHAPE_JAVA: &str = r#"package demo.sub;

import demo.Greeter;
import demo.Util;

public interface Shape {
    default String describe() {
        return new Greeter("s").greet("shape");
    }

    record Box(int w) implements Shape {
        public Box {
            Util.twice(w);
        }
    }
}
"#;

const MVN_APP_TEST_JAVA: &str = r#"package demo;

class AppTest {
    void greets() {
        new Greeter("t").greet("test");
    }
}
"#;

fn write_sources(dir: &Path) {
    let source = dir.join(SOURCE_DIR);
    std::fs::create_dir_all(&source).unwrap();
    std::fs::write(source.join("Greeter.java"), GREETER_JAVA).unwrap();
    std::fs::write(source.join("Plain.java"), PLAIN_JAVA).unwrap();
    std::fs::write(source.join("Point.java"), POINT_JAVA).unwrap();
    std::fs::write(source.join("Range.java"), RANGE_JAVA).unwrap();
    std::fs::write(source.join("App.java"), APP_JAVA).unwrap();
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

fn range_text(text: &str, range: serpiff_lsp::Range) -> String {
    let line = text.lines().nth(range.start.line as usize).unwrap();
    if range.start.line != range.end.line {
        return format!(
            "<multi-line from {}:{}>",
            range.start.line, range.start.character
        );
    }
    let start = serpiff_lsp::char_index_from_position(range.start, line);
    let end = serpiff_lsp::char_index_from_position(range.end, line);
    line.chars().skip(start).take(end - start).collect()
}

fn jdtls_config(root: &Path, data: &Path) -> LspConfig {
    let mut config = LspConfig::new(root.to_path_buf());
    config.command = "jdtls".to_string();
    config.args = vec![
        "--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=false".to_string(),
        "-data".to_string(),
        data.to_string_lossy().into_owned(),
    ];
    config.initialization_options =
        Some(json!({"settings": {"java": {"autobuild": {"enabled": false}}}}));
    config.readiness_signal = Some(ReadinessSignal::JdtlsLanguageStatus);
    config.open_documents_language_id = Some("java".to_string());
    config.initialize_timeout = Duration::from_secs(120);
    config.request_timeout = Duration::from_secs(60);
    config
}

async fn wait_for_ready(server: &LspServer, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        match server.state() {
            LspState::Ready => return,
            LspState::Failed => panic!("jdtls failed: {:?}", server.failure()),
            state => {
                if Instant::now() >= deadline {
                    panic!("jdtls not ready within {timeout:?} (state: {state:?})");
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

#[tokio::test]
async fn hover_definition_and_outgoing_calls_against_real_jdtls() {
    if !jdtls_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    std::fs::create_dir(&root).unwrap();
    write_sources(&root);
    let data = base.join("data");
    let server = LspServer::new(jdtls_config(&root, &data));

    let app = Path::new(SOURCE_DIR).join("App.java");
    let greeter = Path::new(SOURCE_DIR).join("Greeter.java");
    let started = Instant::now();

    // The spawn stays `Starting` until `language/status` says `ServiceReady`
    // and the 2-second wait after it (no `Searching...` here) is over, so the
    // request that triggers it never reaches jdtls.
    let greet_call = position_of(APP_JAVA, "greet(\"a\")", 0, 0);
    match server.hover(&app, greet_call).await {
        Err(serpiff_lsp::Error::Unavailable(_)) => {}
        other => panic!("expected the first request to be rejected as starting, got {other:?}"),
    }
    assert_eq!(server.state(), LspState::Starting);
    wait_for_ready(&server, Duration::from_secs(120)).await;
    eprintln!("jdtls ready after {:?}", started.elapsed());

    // hover across files (answered only because `didOpen` went out first):
    // the raw shape, before `hover_doc`'s cleanup — a `MarkedString[]`
    // (fenced `java` signature, the doc, a `Source:` link line).
    let hover = server
        .hover(&app, greet_call)
        .await
        .expect("hover")
        .expect("a hover for greet");
    assert!(
        hover
            .contents
            .starts_with("```java\nString Greeter.greet(String name)\n```"),
        "{:?}",
        hover.contents
    );
    assert!(
        hover.contents.contains("Greets by name."),
        "{:?}",
        hover.contents
    );
    assert!(
        hover.contents.contains("\nSource: "),
        "{:?}",
        hover.contents
    );

    // definition across files: a plain Location on the method's name.
    let definitions = server
        .definition(&app, greet_call)
        .await
        .expect("definition");
    assert_eq!(definitions.len(), 1, "{definitions:?}");
    assert_eq!(definitions[0].path, greeter);
    assert_eq!(range_text(GREETER_JAVA, definitions[0].range), "greet");

    // Calls from `main`.
    let main_decl = position_of(APP_JAVA, "main(", 0, 0);
    let calls = server
        .outgoing_calls(&app, main_decl)
        .await
        .expect("outgoing_calls");
    let names: Vec<&str> = calls.iter().map(|c| c.name.as_str()).collect();
    eprintln!("outgoing calls from main: {names:?}");

    // `to.name` carries the signature; a callee invoked from two places
    // comes back as several elements (each with the same target).
    let greets: Vec<_> = calls
        .iter()
        .filter(|c| c.name == "greet(String) : String")
        .collect();
    assert!(greets.len() >= 2, "{names:?}");
    for call in &greets {
        assert_eq!(call.location.path, greeter);
        assert_eq!(range_text(GREETER_JAVA, call.selection), "greet");
        assert_eq!(call.selection, greets[0].selection);
        assert!(!call.from_ranges.is_empty());
    }

    // An explicit constructor: name with its signature, selection = the
    // constructor's own name (so it resolves to `method:Greeter.Greeter`),
    // range = the whole constructor.
    let ctor = calls
        .iter()
        .find(|c| c.name == "Greeter(String)")
        .unwrap_or_else(|| panic!("expected Greeter(String), got {names:?}"));
    assert_eq!(ctor.location.path, greeter);
    assert_eq!(range_text(GREETER_JAVA, ctor.selection), "Greeter");
    assert_eq!(ctor.selection.start.line, 7);
    assert!(ctor.location.range.end.line > ctor.location.range.start.line);

    // No explicit constructor: the callee is the CLASS (name = the type
    // name, no parentheses; selection = the class's name).
    let plain = calls
        .iter()
        .find(|c| c.name == "Plain")
        .unwrap_or_else(|| panic!("expected Plain, got {names:?}"));
    assert_eq!(
        plain.location.path,
        Path::new(SOURCE_DIR).join("Plain.java")
    );
    assert_eq!(range_text(PLAIN_JAVA, plain.selection), "Plain");

    // A record's compact constructor is an explicit constructor.
    let compact = calls
        .iter()
        .find(|c| c.name == "Range(int, int)")
        .unwrap_or_else(|| panic!("expected Range(int, int), got {names:?}"));
    assert_eq!(range_text(RANGE_JAVA, compact.selection), "Range");
    assert_eq!(compact.selection.start.line, 4);

    // A record's implicit canonical constructor (`new Point(1, 2)`) and its
    // implicit accessors have no source: jdtls reports no element for them.
    assert!(
        !names
            .iter()
            .any(|n| n.starts_with("Point") || n.starts_with("x(")),
        "{names:?}"
    );

    server.stop().await;
    assert_eq!(server.state(), LspState::Off);

    // Nothing was written into the worktree (the JVM property and the
    // `initializationOptions` keep jdtls's Eclipse metadata and the build
    // output out), while `-data` was used.
    for name in [".project", ".classpath", ".settings", "bin", "target"] {
        assert!(
            !root.join(name).exists(),
            "the worktree must not get a {name}"
        );
    }
    assert!(data.exists(), "the -data directory should have been used");
    eprintln!("jdtls integration took {:?}", started.elapsed());
}

/// What one caller looks like after merging the elements that name the same
/// caller (jdtls sends `main` as two elements for `greet(String)`, one per
/// call site, each carrying both `fromRanges`): `(path, name, kind,
/// declaration start, call positions)`, positions as `(1-based line, 0-based
/// column)` sorted. Callers with the same name (`run()`, `{...}`) are told apart
/// by where their declaration range starts.
type Caller = (String, String, SymbolKind, (u32, u32), Vec<(u32, u32)>);

type CallerKey = (String, String, (u32, u32));

type Row<'a> = (&'a str, &'a str, SymbolKind, (u32, u32), &'a [(u32, u32)]);

fn expected(rows: &[Row]) -> Vec<Caller> {
    let mut callers: Vec<Caller> = rows
        .iter()
        .map(|(p, n, k, s, r)| (p.to_string(), n.to_string(), *k, *s, r.to_vec()))
        .collect();
    callers.sort_by(|a, b| (&a.0, &a.1, a.3).cmp(&(&b.0, &b.1, b.3)));
    callers
}

/// `incoming_calls` at the `occurrence`-th `needle` of `text` (a file of the
/// Maven fixture), merged per caller. Checks the raw shape on the way: each
/// element's `selection` is a call position (one of its own `fromRanges`) and
/// starts with `callee` in the caller's file, not the caller's name.
async fn merged_incoming(
    server: &LspServer,
    file: &str,
    text: &str,
    needle: &str,
    callee: &str,
    texts: &std::collections::HashMap<&str, &str>,
) -> Vec<Caller> {
    let pos = position_of(text, needle, 0, 0);
    let calls = server
        .incoming_calls(Path::new(file), pos)
        .await
        .unwrap_or_else(|e| panic!("incoming_calls for {needle:?}: {e}"));
    eprintln!("incoming elements for {needle:?}: {}", calls.len());
    let mut merged: std::collections::BTreeMap<CallerKey, (SymbolKind, Vec<_>)> =
        Default::default();
    for call in &calls {
        let path = call.location.path.to_string_lossy().into_owned();
        let source = texts
            .get(path.as_str())
            .unwrap_or_else(|| panic!("unexpected caller file {path}"));
        // The range is the whole invocation expression, starting at the
        // method name (`greet("a")`) or at `new` (`new Greeter("a")`); a
        // method reference (`g::greet`) is just the name.
        let selected = range_text(source, call.selection);
        assert!(
            selected.starts_with(callee),
            "selection of {} is the call position, got {selected:?}: {call:?}",
            call.name
        );
        let at = |r: serpiff_lsp::Range| (r.start.line + 1, r.start.character);
        assert!(
            call.from_ranges
                .iter()
                .any(|r| at(*r) == at(call.selection)),
            "selection is one of fromRanges: {call:?}"
        );
        for r in &call.from_ranges {
            assert!(range_text(source, *r).starts_with(callee), "{call:?}");
        }
        let entry = merged
            .entry((
                path,
                call.name.clone(),
                (
                    call.location.range.start.line + 1,
                    call.location.range.start.character,
                ),
            ))
            .or_insert((call.kind, Vec::new()));
        assert_eq!(entry.0, call.kind);
        for r in &call.from_ranges {
            if !entry.1.contains(&at(*r)) {
                entry.1.push(at(*r));
            }
        }
    }
    merged
        .into_iter()
        .map(|((p, n, s), (k, mut r))| {
            r.sort();
            (p, n, k, s, r)
        })
        .collect()
}

/// `callHierarchy/incomingCalls` against a real `jdtls` on a Maven project
/// (Issue #324, docs/design.md §12 "Java の呼び出し元"): the raw shape the
/// callers route builds on. Compared as sets of (path, name, declaration start, call positions),
/// independent of jdtls's element order and of how many elements it splits one
/// caller into.
#[tokio::test]
async fn incoming_calls_against_real_jdtls_on_a_maven_project() {
    if !jdtls_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    let files: [(&str, &str); 7] = [
        ("pom.xml", MAVEN_POM_XML),
        ("src/main/java/demo/Greeter.java", MVN_GREETER_JAVA),
        ("src/main/java/demo/Util.java", MVN_UTIL_JAVA),
        ("src/main/java/demo/App.java", MVN_APP_JAVA),
        ("src/main/java/demo/Kind.java", MVN_KIND_JAVA),
        ("src/main/java/demo/sub/Shape.java", MVN_SHAPE_JAVA),
        ("src/test/java/demo/AppTest.java", MVN_APP_TEST_JAVA),
    ];
    for (path, text) in files {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, text).unwrap();
    }
    let texts: std::collections::HashMap<&str, &str> = files.into_iter().collect();
    let data = base.join("data");
    let mut config = jdtls_config(&root, &data);
    // No network (docs/design.md §1: tests need none): Maven's import is
    // offline, which works wherever `~/.m2` already holds Maven's default
    // plugins and leaves the callers empty elsewhere (handled below).
    config.initialization_options = Some(json!({"settings": {"java": {
        "autobuild": {"enabled": false},
        "import": {"maven": {"offline": {"enabled": true}}}
    }}}));
    // A backstop: the first request is rejected while jdtls is `Starting`
    // (below), but should jdtls become ready early, `incomingCalls` waits for
    // the end of indexing, which can take minutes under load.
    config.request_timeout = Duration::from_secs(300);
    let server = LspServer::new(config);
    let started = Instant::now();

    let greeter = "src/main/java/demo/Greeter.java";
    // The spawn stays `Starting` until `ServiceReady` and the end of the
    // `Searching...` that follows the import, so this request never reaches
    // jdtls.
    match server
        .incoming_calls(
            Path::new(greeter),
            position_of(MVN_GREETER_JAVA, "greet(String name)", 0, 0),
        )
        .await
    {
        Err(serpiff_lsp::Error::Unavailable(_)) => {}
        other => panic!("expected the first request to be rejected as starting, got {other:?}"),
    }
    assert_eq!(server.state(), LspState::Starting);
    wait_for_ready(&server, Duration::from_secs(300)).await;
    eprintln!("jdtls (Maven) ready after {:?}", started.elapsed());

    // `greet(String)`: callers across files, from `src/test/java`, another
    // package, lambdas, anonymous classes (also an enum constant's body, the
    // `Kind$1`), a nested class, a field initializer and a constructor.
    // `main` calls it at line 25 and, as the method reference `g::greet`,
    // at line 30. The lambda's `run()` (line 27) and the anonymous class's
    // `run()` (lines 32-35) are different callers, told apart by where their
    // range starts.
    let greet = merged_incoming(
        &server,
        greeter,
        MVN_GREETER_JAVA,
        "greet(String name)",
        "greet",
        &texts,
    )
    .await;
    if greet.is_empty() {
        // Skip only when the import itself failed (docs/design.md §8: a failed
        // import answers nothing, hover included); callers missing while jdtls
        // does answer are a failure.
        let hover = server
            .hover(
                Path::new("src/main/java/demo/App.java"),
                position_of(MVN_APP_JAVA, "Greeter g", 0, 0),
            )
            .await
            .expect("hover");
        assert!(
            hover.is_none_or(|h| h.contents.trim().is_empty()),
            "jdtls answers hover but gave no callers of greet(String)"
        );
        eprintln!(
            "skipping the rest of the jdtls Maven test: the offline Maven import failed \
             (the default Maven plugins are probably missing from ~/.m2)"
        );
        server.stop().await;
        return;
    }
    assert_eq!(
        greet,
        expected(&[
            (
                "src/main/java/demo/App.java",
                "App()",
                SymbolKind::Other,
                (19, 4),
                &[(20, 25)]
            ),
            (
                "src/main/java/demo/App.java",
                "accept(String) : void",
                SymbolKind::Other,
                (29, 29),
                &[(29, 36)]
            ),
            (
                "src/main/java/demo/App.java",
                "call() : void",
                SymbolKind::Other,
                (41, 8),
                &[(42, 29)]
            ),
            (
                "src/main/java/demo/App.java",
                "field",
                SymbolKind::Field,
                (13, 4),
                &[(13, 50)]
            ),
            (
                "src/main/java/demo/App.java",
                "main(String[]) : void",
                SymbolKind::Other,
                (23, 4),
                &[(25, 10), (30, 42)]
            ),
            (
                "src/main/java/demo/App.java",
                "run() : void",
                SymbolKind::Other,
                (27, 21),
                &[(27, 29)]
            ),
            (
                "src/main/java/demo/App.java",
                "run() : void",
                SymbolKind::Other,
                (32, 12),
                &[(34, 18)]
            ),
            (
                "src/main/java/demo/Greeter.java",
                "greet(String, int) : String",
                SymbolKind::Other,
                (14, 4),
                &[(15, 15)]
            ),
            (
                "src/main/java/demo/Kind.java",
                "label() : String",
                SymbolKind::Other,
                (6, 8),
                &[(8, 36)]
            ),
            (
                "src/main/java/demo/sub/Shape.java",
                "describe() : String",
                SymbolKind::Other,
                (7, 4),
                &[(8, 32)]
            ),
            (
                "src/test/java/demo/AppTest.java",
                "greets() : void",
                SymbolKind::Other,
                (4, 4),
                &[(5, 25)]
            ),
        ])
    );

    // The call position is the whole invocation expression: from the method
    // name to the closing `)`, without the receiver (`g.`); a constructor
    // from `new`; a method reference `g::greet` is just the name.
    let app_path = Path::new("src/main/java/demo/App.java");
    let main_greet = server
        .incoming_calls(
            Path::new(greeter),
            position_of(MVN_GREETER_JAVA, "greet(String name)", 0, 0),
        )
        .await
        .expect("incoming_calls")
        .into_iter()
        .filter(|c| c.location.path == app_path && c.name == "main(String[]) : void")
        .flat_map(|c| c.from_ranges)
        .map(|r| range_text(MVN_APP_JAVA, r))
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        main_greet.into_iter().collect::<Vec<_>>(),
        vec!["greet".to_string(), "greet(\"main\")".to_string()]
    );
    let main_ctor = server
        .incoming_calls(
            Path::new(greeter),
            position_of(MVN_GREETER_JAVA, "Greeter(String prefix)", 0, 0),
        )
        .await
        .expect("incoming_calls")
        .into_iter()
        .filter(|c| c.location.path == app_path && c.name == "main(String[]) : void")
        .flat_map(|c| c.from_ranges)
        .map(|r| range_text(MVN_APP_JAVA, r))
        .collect::<Vec<_>>();
    assert_eq!(main_ctor, vec!["new Greeter(\"Hi, \")".to_string()]);

    let greet_times = merged_incoming(
        &server,
        greeter,
        MVN_GREETER_JAVA,
        "greet(String name, int times)",
        "greet",
        &texts,
    )
    .await;
    assert_eq!(
        greet_times,
        expected(&[(
            "src/main/java/demo/App.java",
            "main(String[]) : void",
            SymbolKind::Other,
            (23, 4),
            &[(26, 10)]
        ),])
    );

    // A constructor: `new Greeter(..)` call sites; a field initializer is a
    // caller (kind Field).
    let ctor = merged_incoming(
        &server,
        greeter,
        MVN_GREETER_JAVA,
        "Greeter(String prefix)",
        "new Greeter",
        &texts,
    )
    .await;
    assert_eq!(
        ctor,
        expected(&[
            (
                "src/main/java/demo/App.java",
                "App()",
                SymbolKind::Other,
                (19, 4),
                &[(20, 8)]
            ),
            (
                "src/main/java/demo/App.java",
                "call() : void",
                SymbolKind::Other,
                (41, 8),
                &[(42, 12)]
            ),
            (
                "src/main/java/demo/App.java",
                "field",
                SymbolKind::Field,
                (13, 4),
                &[(13, 33)]
            ),
            (
                "src/main/java/demo/App.java",
                "main(String[]) : void",
                SymbolKind::Other,
                (23, 4),
                &[(24, 20)]
            ),
            (
                "src/main/java/demo/Kind.java",
                "label() : String",
                SymbolKind::Other,
                (6, 8),
                &[(8, 19)]
            ),
            (
                "src/main/java/demo/sub/Shape.java",
                "describe() : String",
                SymbolKind::Other,
                (7, 4),
                &[(8, 15)]
            ),
            (
                "src/test/java/demo/AppTest.java",
                "greets() : void",
                SymbolKind::Other,
                (4, 4),
                &[(5, 8)]
            ),
        ])
    );

    // `Util.twice`: initializer blocks (name `{...}`, wire kind Constructor (9),
    // `SymbolKind::Other` in serpiff_lsp; the static and the instance one are
    // told apart by their range), a
    // constant field (`N`, Constant), an enum constant (`A`, EnumMember) and a
    // record's compact constructor (`Box(int)`).
    let twice = merged_incoming(
        &server,
        "src/main/java/demo/Util.java",
        MVN_UTIL_JAVA,
        "twice(int x)",
        "twice",
        &texts,
    )
    .await;
    assert_eq!(
        twice,
        expected(&[
            (
                "src/main/java/demo/App.java",
                "N",
                SymbolKind::Constant,
                (7, 4),
                &[(7, 30)]
            ),
            (
                "src/main/java/demo/App.java",
                "main(String[]) : void",
                SymbolKind::Other,
                (23, 4),
                &[(37, 24)]
            ),
            (
                "src/main/java/demo/App.java",
                "{...}",
                SymbolKind::Other,
                (9, 4),
                &[(10, 32)]
            ),
            (
                "src/main/java/demo/App.java",
                "{...}",
                SymbolKind::Other,
                (15, 4),
                &[(16, 32)]
            ),
            (
                "src/main/java/demo/Kind.java",
                "A",
                SymbolKind::EnumMember,
                (4, 4),
                &[(4, 11)]
            ),
            (
                "src/main/java/demo/sub/Shape.java",
                "Box(int)",
                SymbolKind::Other,
                (12, 8),
                &[(13, 17)]
            ),
        ])
    );

    // A generic method.
    let id = merged_incoming(
        &server,
        greeter,
        MVN_GREETER_JAVA,
        "id(T value)",
        "id",
        &texts,
    )
    .await;
    assert_eq!(
        id,
        expected(&[(
            "src/main/java/demo/App.java",
            "main(String[]) : void",
            SymbolKind::Other,
            (23, 4),
            &[(37, 16)]
        ),])
    );

    server.stop().await;
    assert_eq!(server.state(), LspState::Off);

    // Nothing was written into the worktree, while `-data` was used.
    for name in [".project", ".classpath", ".settings", "bin"] {
        assert!(
            !root.join(name).exists(),
            "the worktree must not get a {name}"
        );
    }
    // The Maven import does create the (empty) output directories
    // `target/classes` and `target/test-classes`, but no file.
    fn files_under(dir: &Path) -> Vec<std::path::PathBuf> {
        let mut files = Vec::new();
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                files.extend(files_under(&path));
            } else {
                files.push(path);
            }
        }
        files
    }
    assert_eq!(
        files_under(&root.join("target")),
        Vec::<std::path::PathBuf>::new()
    );
    assert!(data.exists(), "the -data directory should have been used");
    eprintln!(
        "jdtls Maven incoming-calls test took {:?}",
        started.elapsed()
    );
}

const REF_LIMITS_JAVA: &str = "package demo;

public class Limits {
    public static final int MAX = 3;
    public int size = 1;
}
";

const REF_APP_JAVA: &str = "package demo;

import demo.Limits;

public class RefApp {
    int a() {
        return Limits.MAX;
    }

    int b(Limits l) {
        l.size = Limits.MAX;
        return l.size;
    }
}
";

/// `textDocument/references` against a real `jdtls` on a Maven project
/// (Issue #917, docs/design.md §12 "使用箇所"): a constant, a class and a
/// field, without the declaration itself. jdtls returns the `import` line
/// even with `includeDeclaration: false` (the server removes it by the unit's
/// kind), so it is expected here. Skips like the incoming-calls test when the
/// offline Maven import failed.
#[tokio::test]
async fn references_against_real_jdtls_on_a_maven_project() {
    if !jdtls_available() {
        return;
    }

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    let files: [(&str, &str); 3] = [
        ("pom.xml", MAVEN_POM_XML),
        ("src/main/java/demo/Limits.java", REF_LIMITS_JAVA),
        ("src/main/java/demo/RefApp.java", REF_APP_JAVA),
    ];
    for (path, text) in files {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, text).unwrap();
    }
    let data = base.join("data");
    let mut config = jdtls_config(&root, &data);
    config.initialization_options = Some(json!({"settings": {"java": {
        "autobuild": {"enabled": false},
        "import": {"maven": {"offline": {"enabled": true}}}
    }}}));
    config.request_timeout = Duration::from_secs(300);
    let server = LspServer::new(config);
    let limits = Path::new("src/main/java/demo/Limits.java");

    // The first request is rejected while jdtls is `Starting`.
    match server
        .references(limits, position_of(REF_LIMITS_JAVA, "MAX", 0, 0))
        .await
    {
        Err(serpiff_lsp::Error::Unavailable(_)) => {}
        other => panic!("expected the first request to be rejected as starting, got {other:?}"),
    }
    wait_for_ready(&server, Duration::from_secs(300)).await;

    // 0-based lines of RefApp.java, sorted.
    let lines_of = |locations: &[serpiff_lsp::Location]| {
        let mut lines: Vec<(String, u32)> = locations
            .iter()
            .map(|l| (l.path.to_string_lossy().into_owned(), l.range.start.line))
            .collect();
        lines.sort();
        lines
    };
    let app = "src/main/java/demo/RefApp.java".to_string();

    let max = server
        .references(limits, position_of(REF_LIMITS_JAVA, "MAX", 0, 0))
        .await
        .expect("MAX");
    if max.is_empty() {
        let hover = server
            .hover(
                Path::new("src/main/java/demo/RefApp.java"),
                position_of(REF_APP_JAVA, "Limits l", 0, 0),
            )
            .await
            .expect("hover");
        assert!(
            hover.is_none_or(|h| h.contents.trim().is_empty()),
            "jdtls answers hover but gave no references of MAX"
        );
        eprintln!(
            "skipping the jdtls references test: the offline Maven import failed \
             (the default Maven plugins are probably missing from ~/.m2)"
        );
        server.stop().await;
        return;
    }
    // Lines 6 and 10; the declaration (Limits.java line 3) is not there.
    assert_eq!(
        lines_of(&max),
        vec![(app.clone(), 6), (app.clone(), 10)],
        "{max:?}"
    );

    // `Limits`: the `import` line (2) is there; the parameter (9) and the
    // qualifiers (6, 10).
    let class = server
        .references(limits, position_of(REF_LIMITS_JAVA, "Limits", 0, 0))
        .await
        .expect("Limits");
    assert_eq!(
        lines_of(&class),
        vec![
            (app.clone(), 2),
            (app.clone(), 6),
            (app.clone(), 9),
            (app.clone(), 10)
        ],
        "{class:?}"
    );

    // `size`: the write (10) and the read (11).
    let size = server
        .references(limits, position_of(REF_LIMITS_JAVA, "size", 0, 0))
        .await
        .expect("size");
    assert_eq!(
        lines_of(&size),
        vec![(app.clone(), 10), (app.clone(), 11)],
        "{size:?}"
    );

    server.stop().await;
}
