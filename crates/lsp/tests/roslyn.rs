//! Integration test against a real `roslyn-language-server` (Issue #335,
//! docs/design.md §8 "C#").
//!
//! Not `#[ignore]`: per docs/design.md §1 "共通ルール（Rust）" ("開発機で
//! 通ること" is the standard), same as the other language-server tests —
//! this skips gracefully (with an `eprintln!`, not a silent pass) wherever
//! `roslyn-language-server --stdio` (stdin closed) doesn't exit 0.
//!
//! The launch settings mirror `core::lsp::LspManager`'s C# ones: the
//! solution / project is sent by the client right after `initialized`
//! ([`LspConfig::project_open_resolver`]), the MSBuild environment keeps
//! `obj/` and `bin/` out of the worktree (`UseArtifactsOutput` +
//! `ArtifactsPath`), `didOpen` goes out before the first request into a file,
//! and `workspace/projectInitializationComplete` is the readiness signal.
//! Three fixtures: a one-project worktree (c-b in the design: restore runs,
//! so readiness also waits for the reload that applies it), the same with
//! the `.csproj` at the worktree root (the local function Calls test, which
//! needs top-level statements), and a worktree with no project at all (c-c:
//! nothing is sent, ready at once, a file resolves its own symbols, but not
//! those of another file, opened or not).

use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serpiff_lsp::{
    CallTarget, LspConfig, LspServer, LspState, Position, ProjectOpen, ReadinessSignal,
};
use tempfile::TempDir;
use tracing_subscriber::Layer;
use tracing_subscriber::layer::{Context, SubscriberExt};

/// Where `roslyn-language-server` is: on `PATH`, else where `dotnet tool
/// install --global` puts it (`$DOTNET_CLI_HOME/.dotnet/tools`, or
/// `~/.dotnet/tools` — `core::lsp::install`'s `dotnet_tools_dir`), through the
/// same resolution the server's own spawn uses.
fn roslyn_command() -> Option<String> {
    let home = ["DOTNET_CLI_HOME", "HOME", "USERPROFILE"]
        .iter()
        .find_map(|key| std::env::var_os(key).filter(|v| !v.is_empty()));
    let tools = home.map(|home| PathBuf::from(home).join(".dotnet").join("tools"));
    serpiff_lsp::resolve_command_with_fallback_dir(
        "roslyn-language-server",
        false,
        tools.as_deref(),
    )
    .ok()
    .map(|path| path.to_string_lossy().into_owned())
}

/// The command to run, or `None` (with a note on stderr) to skip the test:
/// `roslyn-language-server --stdio` with stdin closed must exit 0.
fn roslyn_available() -> Option<String> {
    let Some(command) = roslyn_command() else {
        eprintln!("skipping roslyn integration test: `roslyn-language-server` not found");
        return None;
    };
    let output = std::process::Command::new(&command)
        .arg("--stdio")
        .stdin(std::process::Stdio::null())
        .output();
    match output {
        Ok(output) if output.status.success() => Some(command),
        Ok(output) => {
            eprintln!(
                "skipping roslyn integration test: `{command} --stdio` exited with {}",
                output.status
            );
            None
        }
        Err(e) => {
            eprintln!("skipping roslyn integration test: `{command}` not runnable: {e}");
            None
        }
    }
}

const APP_CSPROJ: &str = "<Project Sdk=\"Microsoft.NET.Sdk\">
  <PropertyGroup>
    <OutputType>Library</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
  </PropertyGroup>
</Project>
";

/// `APP_CSPROJ` as an executable: top-level statements need `Exe`.
fn exe_csproj() -> String {
    APP_CSPROJ.replace(
        "<OutputType>Library</OutputType>",
        "<OutputType>Exe</OutputType>",
    )
}

const GREETER_CS: &str = "namespace Demo;

/// <summary>Greets people.</summary>
public class Greeter
{
    public const int Max = 3;
    private readonly string _prefix;
    private static readonly string Tag = \"t\";
    public string Name { get; set; } = \"x\";

    static Greeter()
    {
        Tag.ToString();
    }

    public Greeter(string prefix)
    {
        _prefix = prefix;
    }

    /// <summary>Greets name.</summary>
    /// <returns>The greeting, e.g. <c>Hi</c>.</returns>
    public string Greet(string name)
    {
        return Format(_prefix, name) + Max + Name;
    }

    public string Greet(string name, int times)
    {
        return Greet(name);
    }

    private static string Format(string a, string b) => a + b;
}

public struct Vec
{
    public int V;
    public static bool operator <(Vec a, Vec b) => a.V < b.V;
    public static bool operator >(Vec a, Vec b) => a.V > b.V;
    public static Vec operator <<(Vec a, int n) => new Vec { V = a.V << n };
}

public enum Color { Red, Green }

public struct Pt
{
    public int X;
    public Pt(int x) { X = x; }
}
";

const PROGRAM_CS: &str = "namespace Demo;

public class Program
{
    public static void Main()
    {
        var g = new Greeter(\"hi\");
        g.Greet(\"bob\");
        g.Greet(\"amy\", 2);
        var c = Color.Red;
        var p = new Pt(1);
        var lt = new Vec() < new Vec();
        var sh = new Vec() << 2;
        var n = g.Name;
        g.Name = \"z\";
        Console.WriteLine(Greeter.Max + p.X);
    }

    public string Prop => new Greeter(\"p\").Greet(\"prop\");
    public static readonly string Field = new Greeter(\"f\").Greet(\"field\");
}
";

fn write_sources(dir: &Path) {
    std::fs::create_dir_all(dir.join("src")).unwrap();
    std::fs::write(dir.join("src/Greeter.cs"), GREETER_CS).unwrap();
    std::fs::write(dir.join("src/Program.cs"), PROGRAM_CS).unwrap();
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

/// A config with the launch settings `core::lsp::LspManager` gives C#,
/// loading `open` (`None`: nothing is sent), with MSBuild's output in
/// `artifacts`.
fn roslyn_config(
    command: &str,
    root: &Path,
    artifacts: &Path,
    open: Option<ProjectOpen>,
) -> LspConfig {
    let mut config = LspConfig::new(root.to_path_buf());
    config.command = command.to_string();
    config.args = vec!["--stdio".to_string()];
    config.project_open_resolver = Some(Arc::new(move || open.clone().into()));
    config.extra_env = vec![
        ("UseArtifactsOutput".to_string(), "true".to_string()),
        (
            "ArtifactsPath".to_string(),
            artifacts.to_string_lossy().into_owned(),
        ),
        ("NuGetAudit".to_string(), "false".to_string()),
        ("MSBUILDDISABLENODEREUSE".to_string(), "1".to_string()),
        ("DOTNET_CLI_TELEMETRY_OPTOUT".to_string(), "1".to_string()),
        ("LC_ALL".to_string(), "en_US.UTF-8".to_string()),
    ];
    config.readiness_signal = Some(ReadinessSignal::RoslynProjectInitialization);
    config.kill_process_tree = true;
    config.limit_outgoing_to_item_range = true;
    config.widen_empty_ranges = true;
    config.open_documents_language_id = Some("csharp".to_string());
    config.initialize_timeout = Duration::from_secs(120);
    config.request_timeout = Duration::from_secs(60);
    config
}

async fn wait_for_ready(server: &LspServer, timeout: Duration) -> Duration {
    let started = Instant::now();
    loop {
        match server.state() {
            LspState::Ready => return started.elapsed(),
            LspState::Failed => panic!("roslyn failed: {:?}", server.failure()),
            state => {
                if started.elapsed() >= timeout {
                    panic!("roslyn not ready within {timeout:?} (state: {state:?})");
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

fn names(calls: &[CallTarget]) -> Vec<String> {
    calls
        .iter()
        .map(|c| format!("{} (kind {:?})", c.name, c.kind))
        .collect()
}

/// Retries `request` while it answers "still loading this file" (503
/// `starting` for the server; c-c only, Issue #567), up to 60 seconds.
/// Returns the first other result and how long that took.
async fn until_file_loaded<T, F, Fut>(what: &str, mut request: F) -> (T, Duration)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = serpiff_lsp::Result<T>>,
{
    let started = Instant::now();
    loop {
        match request().await {
            Err(serpiff_lsp::Error::FileLoading) => {
                assert!(
                    started.elapsed() < Duration::from_secs(60),
                    "{what}: the file was not loaded within 60s"
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Ok(value) => return (value, started.elapsed()),
            Err(e) => panic!("{what}: {e}"),
        }
    }
}

/// What `spawn_roslyn_file_guard` (`src/server.rs`) logs when the safety net,
/// not Roslyn's log, ended a file's wait.
const FILE_GUARD_WARNING: &str = "Roslyn's load of a file-based program was not reported in time";

thread_local! {
    static RECORDING: Cell<bool> = const { Cell::new(false) };
    static MESSAGES: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

/// Collects the events of the thread that called [`record_events`]. The
/// subscriber is global and installed once: tracing caches whether a callsite
/// is enabled from the first thread to reach it, so a per-thread default
/// could miss a warning that a concurrent test hit first.
struct ThreadRecorder;

impl<S: tracing::Subscriber> Layer<S> for ThreadRecorder {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        if !RECORDING.with(Cell::get) {
            return;
        }
        struct Message(String);
        impl tracing::field::Visit for Message {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                if field.name() == "message" {
                    self.0 = format!("{value:?}");
                }
            }
        }
        let mut message = Message(String::new());
        event.record(&mut message);
        MESSAGES.with(|m| m.borrow_mut().push(message.0));
    }
}

/// Starts recording this thread's events (a `#[tokio::test]` runs its tasks
/// on its own thread), dropping what an earlier test on it left.
fn record_events() {
    static INSTALL: std::sync::Once = std::sync::Once::new();
    INSTALL.call_once(|| {
        let subscriber = tracing_subscriber::registry().with(ThreadRecorder);
        tracing::subscriber::set_global_default(subscriber).expect("a global subscriber");
    });
    MESSAGES.with(|m| m.borrow_mut().clear());
    RECORDING.with(|r| r.set(true));
}

/// Fails if the safety net fired since [`record_events`]. Also fails if the
/// message no longer exists in the server, so that this cannot pass vacuously.
fn assert_file_guard_silent(when: &str) {
    assert!(
        include_str!("../src/server.rs").contains(FILE_GUARD_WARNING),
        "the safety net's warning was reworded; update FILE_GUARD_WARNING"
    );
    let fired = MESSAGES.with(|m| {
        m.borrow()
            .iter()
            .filter(|message| message.contains(FILE_GUARD_WARNING))
            .count()
    });
    assert_eq!(
        fired, 0,
        "the safety net ended a file's wait ({when}), not Roslyn's log"
    );
}

/// Nothing the language server did may have left a build directory in the
/// worktree.
fn assert_worktree_untouched(root: &Path) {
    for name in ["obj", "bin", "artifacts"] {
        assert!(
            !root.join(name).exists(),
            "the worktree must not get a {name}"
        );
        assert!(
            !root.join("src").join(name).exists(),
            "the worktree must not get a src/{name}"
        );
    }
}

#[tokio::test]
async fn hover_definition_and_calls_against_real_roslyn_with_a_project() {
    let Some(command) = roslyn_available() else {
        return;
    };

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    write_sources(&root);
    std::fs::write(root.join("src/App.csproj"), APP_CSPROJ).unwrap();
    let artifacts = base.join("artifacts");
    let server = LspServer::new(roslyn_config(
        &command,
        &root,
        &artifacts,
        Some(ProjectOpen::Projects(vec![root.join("src/App.csproj")])),
    ));

    let program = PathBuf::from("src/Program.cs");
    let greeter = PathBuf::from("src/Greeter.cs");
    let started = Instant::now();

    // The spawn stays `Starting` until the projects are loaded (and, after
    // a restore, reloaded), so the request that triggers it never reaches
    // Roslyn.
    let greet_call = position_of(PROGRAM_CS, "Greet(\"bob\")", 0, 0);
    match server.hover(&program, greet_call).await {
        Err(serpiff_lsp::Error::Unavailable(_)) => {}
        other => panic!("expected the first request to be rejected as starting, got {other:?}"),
    }
    assert_eq!(server.state(), LspState::Starting);
    let ready_in = wait_for_ready(&server, Duration::from_secs(120)).await;
    eprintln!(
        "roslyn (project, restore included) ready after {:?} from the first request",
        ready_in
    );

    // hover across files: a markdown `MarkupContent` — the ```csharp
    // signature, then the doc with Roslyn's escapes and `&nbsp;`s.
    let hover = server
        .hover(&program, greet_call)
        .await
        .expect("hover")
        .expect("a hover for Greet");
    eprintln!("hover contents: {:?}", hover.contents);
    assert!(
        hover
            .contents
            .starts_with("```csharp\nstring Greeter.Greet(string name) (+ 1 overload)\n```"),
        "{:?}",
        hover.contents
    );
    assert!(
        hover.contents.contains("Greets name\\."),
        "{:?}",
        hover.contents
    );
    assert!(hover.contents.contains("&nbsp;"), "{:?}", hover.contents);

    // definition across files.
    let definitions = server
        .definition(&program, greet_call)
        .await
        .expect("definition");
    assert_eq!(definitions.len(), 1, "{definitions:?}");
    assert_eq!(definitions[0].path, greeter);
    assert_eq!(range_text(GREETER_CS, definitions[0].range), "Greet");

    // Calls from `Main`: signature-carrying names, the constructor as a
    // method, and the references that are not calls.
    let main_decl = position_of(PROGRAM_CS, "Main(", 0, 0);
    let calls = server
        .outgoing_calls(&program, main_decl)
        .await
        .expect("outgoing_calls");
    let listed = names(&calls);
    eprintln!("outgoing calls from Main: {listed:#?}");
    for call in &calls {
        eprintln!(
            "  {} -> {}:{} kind={:?}",
            call.name,
            call.location.path.display(),
            range_text(
                if call.location.path == greeter {
                    GREETER_CS
                } else {
                    PROGRAM_CS
                },
                call.selection
            ),
            call.kind
        );
    }
    let greet = calls
        .iter()
        .find(|c| c.name == "Greeter.Greet(string)")
        .unwrap_or_else(|| panic!("expected Greeter.Greet(string), got {listed:?}"));
    assert_eq!(greet.location.path, greeter);
    assert_eq!(range_text(GREETER_CS, greet.selection), "Greet");
    // The overload with two parameters is a different element.
    assert!(
        calls.iter().any(|c| c.name == "Greeter.Greet(string, int)"),
        "{listed:?}"
    );
    // The constructor: a Method whose name is the type's, at the
    // constructor's own name.
    let ctor = calls
        .iter()
        .find(|c| c.name == "Greeter.Greeter(string)")
        .unwrap_or_else(|| panic!("expected Greeter.Greeter(string), got {listed:?}"));
    assert_eq!(range_text(GREETER_CS, ctor.selection), "Greeter");
    assert_eq!(ctor.selection.start.line, 15);

    // Incoming: the callers of `Greet(string)` — `Main` and the two-argument
    // overload.
    let greet_decl = position_of(GREETER_CS, "Greet(string name)", 0, 0);
    let callers = server
        .incoming_calls(&greeter, greet_decl)
        .await
        .expect("incoming_calls");
    let listed_callers = names(&callers);
    eprintln!("incoming calls to Greet(string): {listed_callers:#?}");
    assert!(
        callers.iter().any(|c| c.name == "Program.Main()"),
        "{listed_callers:?}"
    );
    assert!(
        callers
            .iter()
            .any(|c| c.name == "Greeter.Greet(string, int)"),
        "{listed_callers:?}"
    );
    // A property with a getter body is a caller of kind Property.
    let prop_caller = callers
        .iter()
        .find(|c| c.name == "Program.Prop")
        .unwrap_or_else(|| panic!("expected Program.Prop, got {listed_callers:?}"));
    assert_eq!(prop_caller.kind, serpiff_lsp::SymbolKind::Property);

    // A property is a callee (kind Property) and a caller (`Program.Prop` above).
    // Its own calls can be asked for by position, like a method's (the web
    // does not: it only queries units of kind func / method).
    let prop_decl = position_of(PROGRAM_CS, "Prop =>", 0, 0);
    let prop_calls = server
        .outgoing_calls(&program, prop_decl)
        .await
        .expect("outgoing_calls of a property");
    let listed_prop = names(&prop_calls);
    eprintln!("outgoing from Program.Prop: {listed_prop:#?}");
    assert!(
        prop_calls.iter().any(|c| c.name == "Greeter.Greet(string)"),
        "{listed_prop:?}"
    );
    // A field initializer is no caller at all: `Field`'s call is not listed
    // among the callers of `Greet(string)`.
    assert!(
        !callers.iter().any(|c| c.name.contains("Field")),
        "{listed_callers:?}"
    );

    let name_decl = position_of(GREETER_CS, "Name { get", 0, 0);
    let prop_hover = server.hover(&greeter, name_decl).await.expect("hover");
    eprintln!("property hover: {prop_hover:?}");

    // Members whose bodies hold calls: the static constructor and the
    // property's kinds.
    let static_ctor = position_of(GREETER_CS, "Greeter()", 0, 0);
    let static_calls = server
        .outgoing_calls(&greeter, static_ctor)
        .await
        .expect("outgoing_calls of the static constructor");
    eprintln!("outgoing from static ctor: {:#?}", names(&static_calls));

    let greet_body = position_of(GREETER_CS, "Greet(string name)", 0, 0);
    let greet_calls = server
        .outgoing_calls(&greeter, greet_body)
        .await
        .expect("outgoing_calls of Greet");
    eprintln!("outgoing from Greet(string): {:#?}", names(&greet_calls));

    // Operators: the shape of a name that has `<` in it (recorded only: Roslyn
    // lists no operator among `Main`'s callees, but names one as a caller or
    // a call hierarchy item).
    for needle in ["operator <(", "operator >(", "operator <<("] {
        let at = position_of(GREETER_CS, needle, 0, 9);
        let callers = server.incoming_calls(&greeter, at).await;
        let outgoing = server.outgoing_calls(&greeter, at).await;
        eprintln!(
            "{needle}: incoming {:?}, outgoing {:?}",
            callers.as_ref().map(|c| names(c)),
            outgoing.as_ref().map(|c| names(c))
        );
    }

    // The struct's constructor and other kinds, from `Main`'s own list above.
    let pt_ctor = position_of(GREETER_CS, "Pt(int x)", 0, 0);
    let pt_calls = server
        .outgoing_calls(&greeter, pt_ctor)
        .await
        .expect("outgoing_calls of Pt");
    eprintln!("outgoing from Pt(int): {:#?}", names(&pt_calls));

    server.stop().await;
    assert_eq!(server.state(), LspState::Off);

    // Nothing was written into the worktree, while ArtifactsPath was used.
    assert_worktree_untouched(&root);
    assert!(artifacts.exists(), "ArtifactsPath should have been used");
    eprintln!("roslyn (project) integration took {:?}", started.elapsed());
}

#[tokio::test]
async fn hover_and_calls_against_real_roslyn_without_a_project() {
    let Some(command) = roslyn_available() else {
        return;
    };

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    write_sources(&root);
    let artifacts = base.join("artifacts");
    let server = LspServer::new(roslyn_config(&command, &root, &artifacts, None));

    let program = PathBuf::from("src/Program.cs");
    let greeter = PathBuf::from("src/Greeter.cs");
    let started = Instant::now();

    // Nothing to open, so the language as a whole is ready as soon as the
    // spawn is done; a file is answered once Roslyn has loaded it as a
    // file-based program (the first request says so with `FileLoading`).
    match server
        .hover(
            &greeter,
            position_of(GREETER_CS, "Greet(string name)", 0, 0),
        )
        .await
    {
        Err(serpiff_lsp::Error::FileLoading) => {}
        other => panic!("expected the first request to wait for the file, got {other:?}"),
    }
    assert_eq!(server.state(), LspState::Ready);
    let (greeter_hover, waited) = until_file_loaded("hover in the first file", || {
        server.hover(
            &greeter,
            position_of(GREETER_CS, "Greet(string name)", 0, 0),
        )
    })
    .await;
    eprintln!(
        "no project: first hover answered after {:?} ({waited:?} of it waiting for the file): {greeter_hover:?}",
        started.elapsed()
    );
    assert_eq!(server.state(), LspState::Ready);
    let hover = greeter_hover.expect("a hover for Greet");
    assert!(
        hover
            .contents
            .starts_with("```csharp\nstring Greeter.Greet(string name)\n```"),
        "{:?}",
        hover.contents
    );

    // Within the file: a call to a member of the same file resolves.
    let two_arg = position_of(GREETER_CS, "Greet(string name, int times)", 0, 0);
    let calls = server
        .outgoing_calls(&greeter, two_arg)
        .await
        .expect("outgoing_calls in the opened file");
    let listed = names(&calls);
    eprintln!("no project: outgoing from Greet(string, int): {listed:#?}");
    assert!(
        calls.iter().any(|c| c.name == "Greeter.Greet(string)"),
        "{listed:?}"
    );

    // Not across files, even ones that were opened (measured 2026-09-30): the
    // type of another file is unresolved. Only recorded, not asserted: it is
    // an upstream limitation, not a rule of ours.
    let cross = position_of(PROGRAM_CS, "Greet(\"bob\")", 0, 0);
    let (program_hover, _) =
        until_file_loaded("hover in the second file", || server.hover(&program, cross)).await;
    let (definitions, _) = until_file_loaded("definition in the second file", || {
        server.definition(&program, cross)
    })
    .await;
    eprintln!("no project: cross-file hover {program_hover:?}, definition {definitions:?}");

    server.stop().await;
    assert_worktree_untouched(&root);
    eprintln!(
        "roslyn (no project) integration took {:?}",
        started.elapsed()
    );
}

/// c-c, Issue #567 (docs/design.md §8 "C#" → "準備中" → "c-c ではファイルごとに
/// 準備中にする"): requests that follow `ready` at once never get the answers of
/// the temporary project Roslyn uses before it has loaded a bare `.cs` as a
/// file-based program (a BCL hover `null`, Calls `[]` at the moment the file
/// moves). `LspServer` answers `FileLoading` (503 `starting`) meanwhile; once
/// it stops, the very first Calls is the real one and the BCL hover resolves.
/// A second file starts its own wait.
#[tokio::test]
async fn requests_right_after_ready_wait_for_the_file_without_a_project() {
    let Some(command) = roslyn_available() else {
        return;
    };

    record_events();
    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("Program.cs"), TOP_LEVEL_CS).unwrap();
    std::fs::write(
        root.join("Other.cs"),
        "class Other { string M(string s) => s.Trim(); }\n",
    )
    .unwrap();
    let server = LspServer::new(roslyn_config(
        &command,
        &root,
        &base.join("artifacts"),
        None,
    ));
    let program = PathBuf::from("Program.cs");
    let started = Instant::now();

    server.ensure_started().await.expect("ensure_started");
    assert_eq!(server.state(), LspState::Ready);

    let twice_decl = position_of(TOP_LEVEL_CS, "Twice(int x)", 0, 0);
    let write_line = position_of(TOP_LEVEL_CS, "WriteLine", 0, 0);
    // Calls first (the request that used to land on the move and return
    // `[]`), polled the way the web does.
    let (calls, calls_after) = until_file_loaded("outgoing_calls of Twice", || {
        server.outgoing_calls(&program, twice_decl)
    })
    .await;
    eprintln!(
        "c-c: Calls answered {calls_after:?} after ready: {:?}",
        names(&calls)
    );
    // The end came from Roslyn's log (the elapsed time includes the request
    // itself, so it says nothing under load).
    assert_file_guard_silent("Program.cs, Calls");
    assert!(
        calls.iter().any(|c| c.name.starts_with("Helper.Add")),
        "{:?}",
        names(&calls)
    );
    let (callers, _) = until_file_loaded("incoming_calls of Twice", || {
        server.incoming_calls(&program, twice_decl)
    })
    .await;
    assert!(!callers.is_empty(), "{:?}", names(&callers));

    // The BCL resolves once the file is loaded.
    let (hover, _) = until_file_loaded("hover of Console.WriteLine", || {
        server.hover(&program, write_line)
    })
    .await;
    let hover = hover.expect("a hover for Console.WriteLine");
    eprintln!("c-c: BCL hover: {:?}", hover.contents);
    assert!(hover.contents.contains("WriteLine"), "{:?}", hover.contents);

    // Another file waits on its own, and its BCL hover is not `null` either.
    let other = PathBuf::from("Other.cs");
    let trim = Position {
        line: 0,
        character: "class Other { string M(string s) => s.T".len() as u32,
    };
    let (hover, other_after) =
        until_file_loaded("hover of string.Trim", || server.hover(&other, trim)).await;
    let hover = hover.expect("a hover for string.Trim");
    eprintln!(
        "c-c: second file answered after {other_after:?}: {:?}",
        hover.contents
    );
    assert!(hover.contents.contains("Trim"), "{:?}", hover.contents);
    assert_file_guard_silent("Other.cs, hover");

    assert_eq!(server.state(), LspState::Ready);
    server.stop().await;
    assert_worktree_untouched(&root);
    eprintln!(
        "roslyn (no project, per file) integration took {:?}",
        started.elapsed()
    );
}

const TOP_LEVEL_CS: &str = "using System;

Console.WriteLine(\"top!\");
var n = Twice(3);
Console.WriteLine(Show(n));

int Twice(int x) => Helper.Add(x, x);

string Show(int v)
{
    return Twice(v).ToString();
}

static class Helper
{
    public static int Add(int a, int b) => a + b;
    public static int Use() => 1;
}

class K
{
    int M()
    {
        int Inner(int y) => Helper.Use() + y;
        return Inner(1) + Helper.Add(1, 2);
    }
}

class Q
{
    public Q() { Helper.Use(); }

    /// <summary>Doc.</summary>
    [Obsolete]
    public static int Ex(int a) => Helper.Add(a, 1);

    /// <summary>Doc.</summary>
    [Obsolete]
    public int Blk(int a)
    {
        return Helper.Add(a, 2)
            + Helper.Add(a, 3);
    }

    public int P
    {
        get { return Helper.Use(); }
    }
}
";

/// Local functions (design.md §8 "C#" → "Calls（§12）"). Roslyn (measured
/// 2026-09-30, 5.12.0-1.26426.8) returns the calls of the WHOLE enclosing
/// method for a local function's outgoing calls, while the prepared item's
/// `range` is the function itself; `limit_outgoing_to_item_range` (on in
/// `roslyn_config`, as in `core::lsp`) cuts them down. The raw behaviour is
/// only recorded (a second server with the flag off), so an upstream fix
/// does not break this test; the limited answers are asserted, and an
/// ordinary method is asserted to be the same with and without the limit.
///
/// It runs against a project (`Top.csproj`) rather than a bare directory:
/// without one, Roslyn treats a file with top-level statements as a
/// file-based program, answers from a temporary project and then moves the
/// file to another project, and a Calls request that lands on that moment
/// returns `[]` (#540). Each server gets its own `ArtifactsPath` so the two
/// restores do not share build output. With the project, `Program.cs` is one
/// of `Top.csproj`'s default Compile items and is not `didOpen`ed until the
/// server is ready, so it is opened as a document of the real project and
/// never goes through the file-based program path.
#[tokio::test]
async fn top_level_and_nested_local_function_calls_against_real_roslyn() {
    let Some(command) = roslyn_available() else {
        return;
    };

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("Program.cs"), TOP_LEVEL_CS).unwrap();
    std::fs::write(root.join("Top.csproj"), exe_csproj()).unwrap();
    let open = || Some(ProjectOpen::Projects(vec![root.join("Top.csproj")]));
    let server = LspServer::new(roslyn_config(
        &command,
        &root,
        &base.join("artifacts"),
        open(),
    ));
    let mut raw_config = roslyn_config(&command, &root, &base.join("artifacts-raw"), open());
    raw_config.limit_outgoing_to_item_range = false;
    let raw = LspServer::new(raw_config);
    let program = PathBuf::from("Program.cs");

    // The function's name: `Twice` in its declaration line (line index 6).
    let twice_decl = position_of(TOP_LEVEL_CS, "Twice(int x)", 0, 0);
    let inner_decl = position_of(TOP_LEVEL_CS, "Inner(int y)", 0, 0);
    let method_decl = position_of(TOP_LEVEL_CS, "M()", 0, 0);

    // The first request starts each spawn, which stays `Starting` until the
    // project is loaded (and, after a restore, reloaded), so it never
    // reaches Roslyn.
    for s in [&server, &raw] {
        match s.hover(&program, twice_decl).await {
            Err(serpiff_lsp::Error::Unavailable(_)) => {}
            other => panic!("expected the first request to be rejected as starting, got {other:?}"),
        }
        assert_eq!(s.state(), LspState::Starting);
    }
    let ready_in = wait_for_ready(&server, Duration::from_secs(120)).await;
    let raw_ready_in = wait_for_ready(&raw, Duration::from_secs(120)).await;
    eprintln!(
        "roslyn (project, restore included) ready after {ready_in:?} / {raw_ready_in:?} (raw) from the first request"
    );

    let definitions = server
        .definition(&program, position_of(TOP_LEVEL_CS, "Twice(3)", 0, 0))
        .await
        .expect("definition of the local function");
    eprintln!("definition of Twice: {definitions:?}");
    assert!(
        definitions.iter().any(|d| d.range.start.line == 6),
        "{definitions:?}"
    );

    // The raw answer, recorded.
    let raw_twice = raw
        .outgoing_calls(&program, twice_decl)
        .await
        .expect("raw outgoing_calls of Twice");
    eprintln!("raw outgoing from Twice: {:#?}", names(&raw_twice));
    let outside: Vec<(String, u32)> = raw_twice
        .iter()
        .flat_map(|c| {
            c.from_ranges
                .iter()
                .filter(|r| r.start.line != 6)
                .map(|r| (c.name.clone(), r.start.line))
        })
        .collect();
    eprintln!(
        "raw call sites outside Twice's own line (Roslyn's whole-method answer): {outside:?}"
    );
    let raw_inner = raw
        .outgoing_calls(&program, inner_decl)
        .await
        .expect("raw outgoing_calls of Inner");
    eprintln!("raw outgoing from K.Inner: {:#?}", names(&raw_inner));

    // The limited answers.
    let twice = server
        .outgoing_calls(&program, twice_decl)
        .await
        .expect("outgoing_calls of a top-level local function");
    let listed = names(&twice);
    eprintln!("outgoing from Twice: {listed:#?}");
    assert!(
        twice.len() == 1 && twice[0].name.starts_with("Helper.Add"),
        "{listed:?}"
    );
    assert!(
        twice[0].from_ranges.iter().all(|r| r.start.line == 6),
        "{:?}",
        twice[0].from_ranges
    );

    let inner = server
        .outgoing_calls(&program, inner_decl)
        .await
        .expect("outgoing_calls of a local function in a method");
    let listed = names(&inner);
    eprintln!("outgoing from K.Inner: {listed:#?}");
    assert!(
        inner.len() == 1 && inner[0].name.starts_with("Helper.Use"),
        "{listed:?}"
    );

    // An ordinary method: the same with and without the limit.
    let method = server
        .outgoing_calls(&program, method_decl)
        .await
        .expect("outgoing_calls of K.M");
    let raw_method = raw
        .outgoing_calls(&program, method_decl)
        .await
        .expect("raw outgoing_calls of K.M");
    eprintln!("outgoing from K.M: {:#?}", names(&method));
    assert!(!method.is_empty());
    assert_eq!(names(&method), names(&raw_method));
    let sites = |calls: &[CallTarget]| -> Vec<Vec<serpiff_lsp::Range>> {
        calls.iter().map(|c| c.from_ranges.clone()).collect()
    };
    assert_eq!(sites(&method), sites(&raw_method));

    // Every kind of ordinary member of `Q`: unchanged by the limit.
    for (needle, offset) in [
        ("Q()", 0),
        ("Ex(int a)", 0),
        ("Blk(int a)", 0),
        ("int P", 4),
    ] {
        let at = position_of(TOP_LEVEL_CS, needle, 0, offset);
        let limited = server
            .outgoing_calls(&program, at)
            .await
            .expect("outgoing_calls of a Q member");
        let unlimited = raw
            .outgoing_calls(&program, at)
            .await
            .expect("raw outgoing_calls of a Q member");
        eprintln!("outgoing from {needle}: {:?}", names(&limited));
        assert!(!limited.is_empty(), "{needle}");
        assert_eq!(names(&limited), names(&unlimited), "{needle}");
        assert_eq!(sites(&limited), sites(&unlimited), "{needle}");
    }

    let incoming = server
        .incoming_calls(&program, twice_decl)
        .await
        .expect("incoming_calls of a top-level local function");
    let listed = names(&incoming);
    eprintln!("incoming calls to Twice: {listed:#?}");
    assert!(
        incoming.iter().any(|c| c.name.starts_with("Program.Show")),
        "{listed:?}"
    );
    assert!(
        incoming.iter().any(|c| c.name.contains("top-level")),
        "{listed:?}"
    );

    server.stop().await;
    raw.stop().await;
    assert_worktree_untouched(&root);
    for dir in ["artifacts", "artifacts-raw"] {
        assert!(
            base.join(dir).exists(),
            "ArtifactsPath {dir} should have been used"
        );
    }
}

const SHAPES_CS: &str = "namespace Demo;

public interface IShape
{
    double Area();
}

public class Square : IShape
{
    public double Area() { return 1; }
}

public class Circle : IShape
{
    public double Area() { return 3; }
}
";

/// Issue #714: Roslyn answers `implementation` with an empty range on the
/// first character of the name; `widen_empty_ranges` (on for C# in core)
/// turns it into the name, so each implementation of the interface method
/// can be narrowed to the method nested in its class.
#[tokio::test]
async fn implementation_ranges_are_widened_to_the_name_against_real_roslyn() {
    let Some(command) = roslyn_available() else {
        return;
    };

    let dir = TempDir::new().expect("tempdir");
    let base = dir.path().canonicalize().expect("canonicalize tempdir");
    let root = base.join("wt");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/Shapes.cs"), SHAPES_CS).unwrap();
    std::fs::write(root.join("src/App.csproj"), APP_CSPROJ).unwrap();
    let server = LspServer::new(roslyn_config(
        &command,
        &root,
        &base.join("artifacts"),
        Some(ProjectOpen::Projects(vec![root.join("src/App.csproj")])),
    ));
    let shapes = PathBuf::from("src/Shapes.cs");
    let area_decl = position_of(SHAPES_CS, "Area();", 0, 0);

    match server.hover(&shapes, area_decl).await {
        Err(serpiff_lsp::Error::Unavailable(_)) => {}
        other => panic!("expected the first request to be rejected as starting, got {other:?}"),
    }
    wait_for_ready(&server, Duration::from_secs(120)).await;

    let (implementations, _) = until_file_loaded("implementation", || {
        server.implementation(&shapes, area_decl)
    })
    .await;
    eprintln!("implementations of IShape.Area: {implementations:?}");
    assert_eq!(implementations.len(), 2, "{implementations:?}");
    for location in &implementations {
        assert_eq!(location.path, shapes);
        assert_eq!(
            range_text(SHAPES_CS, location.range),
            "Area",
            "{location:?}"
        );
    }
    server.stop().await;
    assert_worktree_untouched(&root);
}
