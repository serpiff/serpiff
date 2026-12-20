//! Unity projects for Roslyn (docs/design.md §8 "C#" → "Unity のプロジェクト",
//! Issue #715): spotting one, reading its editor version, finding that
//! editor's managed DLLs, and writing the `.csproj` serpiff opens in its
//! place. Synchronous (plain `std::fs`); callers run it on a blocking thread.

use std::path::{Path, PathBuf};

/// Where the Unity editors live (docs/design.md §8 "C#" → "Unity のプロジェクト"
/// → "合成する `.csproj`"). Passed in so tests never look at the real
/// `/Applications`.
#[derive(Debug, Clone)]
pub(super) struct UnityLocations {
    /// Unity Hub's default install directory, holding `<version>/Unity.app`.
    pub hub_editor_dir: PathBuf,
    /// The user's home, for Unity Hub's `secondaryInstallPath.json`.
    pub home: Option<PathBuf>,
}

impl UnityLocations {
    /// The real machine's places (macOS only, like the rest of serpiff).
    pub(super) fn system() -> Self {
        UnityLocations {
            hub_editor_dir: PathBuf::from("/Applications/Unity/Hub/Editor"),
            home: std::env::home_dir(),
        }
    }

    /// `Unity.app/Contents/Managed/UnityEngine` of the editor `version`, if
    /// installed: first in the Hub's default directory, then where Hub's
    /// `secondaryInstallPath.json` (one JSON string; empty = unset) points.
    fn managed_dir(&self, version: &str) -> Option<PathBuf> {
        let mut roots = vec![self.hub_editor_dir.clone()];
        if let Some(secondary) = self.secondary_install_path() {
            roots.push(secondary);
        }
        roots
            .into_iter()
            .map(|root| {
                root.join(version)
                    .join("Unity.app/Contents/Managed/UnityEngine")
            })
            .find(|dir| dir.is_dir())
    }

    fn secondary_install_path(&self) -> Option<PathBuf> {
        let file = self
            .home
            .as_ref()?
            .join("Library/Application Support/UnityHub/secondaryInstallPath.json");
        let text = std::fs::read_to_string(file).ok()?;
        let path: String = serde_json::from_str(&text).ok()?;
        let path = path.trim();
        (!path.is_empty()).then(|| PathBuf::from(path))
    }
}

/// A directory with both `Assets/` and `ProjectSettings/ProjectVersion.txt`.
pub(super) fn is_unity_project(dir: &Path) -> bool {
    dir.join("Assets").is_dir() && dir.join("ProjectSettings/ProjectVersion.txt").is_file()
}

/// `m_EditorVersion` of `ProjectSettings/ProjectVersion.txt` (`6000.0.9f1`).
/// `None` when unreadable or not shaped like a version (it becomes a path
/// component, so only `[0-9A-Za-z._-]` is accepted).
pub(super) fn editor_version(project: &Path) -> Option<String> {
    let text = std::fs::read_to_string(project.join("ProjectSettings/ProjectVersion.txt")).ok()?;
    parse_editor_version(&text)
}

fn parse_editor_version(text: &str) -> Option<String> {
    let value = text
        .lines()
        .find_map(|line| line.strip_prefix("m_EditorVersion:"))?
        .trim();
    let shaped = value.starts_with(|c: char| c.is_ascii_digit())
        && value.contains('.')
        && !value.contains("..")
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    shaped.then(|| value.to_string())
}

/// `DefineConstants` of the synthesized project: `UNITY_EDITOR`, then the
/// names Unity uses (the order carries no meaning) — `UNITY_5_3_OR_NEWER` …
/// `UNITY_5_6_OR_NEWER` (when the editor is 5.3 or newer), then
/// `UNITY_<major>_<minor>_OR_NEWER` for every release not newer than
/// `version` (2017–2019: minor 1..=4; 2020–2023: minor 1..=3; 6000 and
/// later: from minor 0). No platform defines. `None` version: only
/// `UNITY_EDITOR`.
pub(super) fn define_constants(version: Option<&str>) -> Vec<String> {
    let mut defines = vec!["UNITY_EDITOR".to_string()];
    let Some((major, minor)) = version.and_then(major_minor) else {
        return defines;
    };
    if major >= 2017 || (major == 5 && minor >= 3) {
        let last = if major >= 2017 { 6 } else { minor.min(6) };
        defines.extend((3..=last).map(|m| format!("UNITY_5_{m}_OR_NEWER")));
    }
    // The last minor of a year: 2017–2019 have 4, 2020–2023 have 3.
    let last_minor = |year: u32| if year <= 2019 { 4 } else { 3 };
    if major >= 2017 {
        for year in (2017..=2023).filter(|y| *y < major) {
            defines.extend((1..=last_minor(year)).map(|m| format!("UNITY_{year}_{m}_OR_NEWER")));
        }
        let minors = if major >= 6000 {
            0..=minor
        } else {
            1..=minor.min(last_minor(major))
        };
        defines.extend(minors.map(|m| format!("UNITY_{major}_{m}_OR_NEWER")));
    }
    defines
}

fn major_minor(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    Some((major, minor))
}

/// What [`synthesize`] wrote.
pub(super) struct Synthesized {
    pub csproj: PathBuf,
    /// The editor version whose Unity could not be found; `None` when Unity
    /// was found or the project's version is unreadable (nothing to name).
    pub missing_editor: Option<String>,
}

/// Writes `<unity_dir>/<index>/Assembly-CSharp-<index>.csproj` for the Unity project at
/// `project` (docs/design.md §8 "C#" → "Unity のプロジェクト" → "合成する
/// `.csproj`"). `None` when it can't be written.
pub(super) fn synthesize(
    project: &Path,
    unity_dir: &Path,
    index: usize,
    locations: &UnityLocations,
) -> Option<Synthesized> {
    let version = editor_version(project);
    let managed = version.as_deref().and_then(|v| locations.managed_dir(v));
    let missing_editor = match (&version, &managed) {
        (Some(v), None) => Some(v.clone()),
        _ => None,
    };
    let text = render_csproj(project, version.as_deref(), managed.as_deref());
    // The file name differs per project: with `UseArtifactsOutput` the
    // intermediate output goes to `<ArtifactsPath>/obj/<project name>/`, which
    // two Unity projects of one session would otherwise share.
    let out_dir = unity_dir.join(index.to_string());
    let csproj = out_dir.join(format!("Assembly-CSharp-{index}.csproj"));
    let written = std::fs::create_dir_all(&out_dir).and_then(|()| std::fs::write(&csproj, text));
    if let Err(error) = written {
        tracing::warn!(%error, path = %csproj.display(), "lsp: couldn't write the synthesized Unity .csproj");
        return None;
    }
    Some(Synthesized {
        csproj,
        missing_editor,
    })
}

/// Known limit: a project path containing `*` or `?` matches no file (an
/// escaped wildcard in a glob's literal part is not taken literally;
/// docs/design.md §8 "C#" → "Unity のプロジェクト" → "割り切り").
fn render_csproj(project: &Path, version: Option<&str>, managed: Option<&Path>) -> String {
    let defines = define_constants(version).join(";");
    let mut compile = Vec::new();
    for dir in ["Assets", "Packages"] {
        let base = msbuild_path(&project.join(dir));
        compile.push(format!(
            "    <Compile Include=\"{base}/**/*.cs\" Exclude=\"{base}/**/*~/**;{base}/**/.*/**;{base}/**/.*\" />"
        ));
    }
    let reference = managed
        .map(|dir| {
            format!(
                "\n    <Reference Include=\"{}/*.dll\" />",
                msbuild_path(dir)
            )
        })
        .unwrap_or_default();
    format!(
        "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    \
         <TargetFramework>netstandard2.1</TargetFramework>\n    \
         <EnableDefaultItems>false</EnableDefaultItems>\n    \
         <LangVersion>9.0</LangVersion>\n    \
         <DefineConstants>$(DefineConstants);{defines}</DefineConstants>\n  </PropertyGroup>\n  \
         <ItemGroup>\n{}{reference}\n  </ItemGroup>\n</Project>\n",
        compile.join("\n")
    )
}

/// `path` as a literal inside an MSBuild item spec (`;` `%` `$` `@` `*` `?`
/// escaped, so a directory name can't be taken for syntax or a wildcard),
/// then XML-attribute-escaped.
fn msbuild_path(path: &Path) -> String {
    let mut out = String::new();
    for c in path.to_string_lossy().chars() {
        match c {
            '%' => out.push_str("%25"),
            ';' => out.push_str("%3B"),
            '$' => out.push_str("%24"),
            '@' => out.push_str("%40"),
            '*' => out.push_str("%2A"),
            '?' => out.push_str("%3F"),
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c => out.push(c),
        }
    }
    out
}

// Unity is not offered on Windows (docs/design.md §109), and these tests build
// Unix paths and file names.
#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;

    fn unity_project(dir: &Path, version: &str) {
        std::fs::create_dir_all(dir.join("Assets")).unwrap();
        std::fs::create_dir_all(dir.join("ProjectSettings")).unwrap();
        std::fs::write(
            dir.join("ProjectSettings/ProjectVersion.txt"),
            format!("m_EditorVersion: {version}\nm_EditorVersionWithRevision: {version} (abc)\n"),
        )
        .unwrap();
    }

    fn defines(version: &str) -> String {
        define_constants(Some(version)).join(";")
    }

    #[test]
    fn a_unity_project_has_assets_and_a_project_version() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(!is_unity_project(tmp.path()));
        std::fs::create_dir(tmp.path().join("Assets")).unwrap();
        assert!(!is_unity_project(tmp.path()));
        unity_project(tmp.path(), "6000.0.9f1");
        assert!(is_unity_project(tmp.path()));
        std::fs::remove_dir(tmp.path().join("Assets")).unwrap();
        assert!(!is_unity_project(tmp.path()));
    }

    #[test]
    fn the_editor_version_is_the_m_editor_version_line() {
        assert_eq!(
            parse_editor_version(
                "m_EditorVersion: 6000.0.9f1\nm_EditorVersionWithRevision: 6000.0.9f1 (x)\n"
            ),
            Some("6000.0.9f1".to_string())
        );
        assert_eq!(
            parse_editor_version("m_EditorVersionWithRevision: 2022.3.1f1 (x)\n"),
            None
        );
        assert_eq!(parse_editor_version("m_EditorVersion: ../../x\n"), None);
        assert_eq!(parse_editor_version("m_EditorVersion:\n"), None);
        assert_eq!(parse_editor_version(""), None);
    }

    #[test]
    fn define_constants_follow_the_versions_unity_writes() {
        assert_eq!(
            defines("6000.0.9f1"),
            "UNITY_EDITOR;UNITY_5_3_OR_NEWER;UNITY_5_4_OR_NEWER;UNITY_5_5_OR_NEWER;UNITY_5_6_OR_NEWER;\
             UNITY_2017_1_OR_NEWER;UNITY_2017_2_OR_NEWER;UNITY_2017_3_OR_NEWER;UNITY_2017_4_OR_NEWER;\
             UNITY_2018_1_OR_NEWER;UNITY_2018_2_OR_NEWER;UNITY_2018_3_OR_NEWER;UNITY_2018_4_OR_NEWER;\
             UNITY_2019_1_OR_NEWER;UNITY_2019_2_OR_NEWER;UNITY_2019_3_OR_NEWER;UNITY_2019_4_OR_NEWER;\
             UNITY_2020_1_OR_NEWER;UNITY_2020_2_OR_NEWER;UNITY_2020_3_OR_NEWER;\
             UNITY_2021_1_OR_NEWER;UNITY_2021_2_OR_NEWER;UNITY_2021_3_OR_NEWER;\
             UNITY_2022_1_OR_NEWER;UNITY_2022_2_OR_NEWER;UNITY_2022_3_OR_NEWER;\
             UNITY_2023_1_OR_NEWER;UNITY_2023_2_OR_NEWER;UNITY_2023_3_OR_NEWER;\
             UNITY_6000_0_OR_NEWER"
        );
        let v2021 = defines("2021.3.5f1");
        assert!(v2021.ends_with("UNITY_2020_3_OR_NEWER;UNITY_2021_1_OR_NEWER;UNITY_2021_2_OR_NEWER;UNITY_2021_3_OR_NEWER"));
        assert!(!v2021.contains("UNITY_2022"));
        assert!(
            defines("6000.2.1f1")
                .ends_with("UNITY_6000_0_OR_NEWER;UNITY_6000_1_OR_NEWER;UNITY_6000_2_OR_NEWER")
        );
        assert_eq!(
            defines("2017.1.0f3"),
            "UNITY_EDITOR;UNITY_5_3_OR_NEWER;UNITY_5_4_OR_NEWER;UNITY_5_5_OR_NEWER;UNITY_5_6_OR_NEWER;UNITY_2017_1_OR_NEWER"
        );
        assert_eq!(
            defines("5.4.0f3"),
            "UNITY_EDITOR;UNITY_5_3_OR_NEWER;UNITY_5_4_OR_NEWER"
        );
        assert_eq!(defines("5.2.1f1"), "UNITY_EDITOR");
        assert_eq!(define_constants(None), vec!["UNITY_EDITOR".to_string()]);
    }

    #[test]
    fn the_editor_is_found_in_the_hub_then_in_the_secondary_install_path() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = tmp.path().join("hub");
        let home = tmp.path().join("home");
        let secondary = tmp.path().join("second");
        let managed =
            |root: &Path, v: &str| root.join(v).join("Unity.app/Contents/Managed/UnityEngine");
        std::fs::create_dir_all(managed(&hub, "6000.0.9f1")).unwrap();
        std::fs::create_dir_all(managed(&secondary, "2022.3.1f1")).unwrap();
        let settings = home.join("Library/Application Support/UnityHub");
        std::fs::create_dir_all(&settings).unwrap();
        let locations = UnityLocations {
            hub_editor_dir: hub.clone(),
            home: Some(home.clone()),
        };
        let write =
            |text: &str| std::fs::write(settings.join("secondaryInstallPath.json"), text).unwrap();

        // No settings file yet.
        assert_eq!(
            locations.managed_dir("6000.0.9f1"),
            Some(managed(&hub, "6000.0.9f1"))
        );
        assert_eq!(locations.managed_dir("2022.3.1f1"), None);
        write(&format!("{:?}", secondary.to_string_lossy()));
        assert_eq!(
            locations.managed_dir("2022.3.1f1"),
            Some(managed(&secondary, "2022.3.1f1"))
        );
        assert_eq!(
            locations.managed_dir("6000.0.9f1"),
            Some(managed(&hub, "6000.0.9f1"))
        );
        // Another version is not a substitute.
        assert_eq!(locations.managed_dir("6000.0.10f1"), None);
        for ignored in ["\"\"", "\"  \"", "{not json", "[\"x\"]", ""] {
            write(ignored);
            assert_eq!(locations.managed_dir("2022.3.1f1"), None, "{ignored}");
        }
        let no_home = UnityLocations {
            home: None,
            ..locations
        };
        assert_eq!(no_home.managed_dir("2022.3.1f1"), None);
    }

    #[test]
    fn the_csproj_globs_the_project_and_references_the_editor_when_installed() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("p&q <1>");
        unity_project(&project, "6000.0.9f1");
        let hub = tmp.path().join("hub");
        std::fs::create_dir_all(hub.join("6000.0.9f1/Unity.app/Contents/Managed/UnityEngine"))
            .unwrap();
        let locations = UnityLocations {
            hub_editor_dir: hub.clone(),
            home: None,
        };

        let out = tmp.path().join("out/unity");
        let done = synthesize(&project, &out, 0, &locations).unwrap();
        assert_eq!(done.csproj, out.join("0/Assembly-CSharp-0.csproj"));
        // Another project gets another file name (and so another `obj/<name>/`).
        let second = synthesize(&project, &out, 1, &locations).unwrap();
        assert_eq!(second.csproj, out.join("1/Assembly-CSharp-1.csproj"));
        assert_eq!(done.missing_editor, None);
        let text = std::fs::read_to_string(&done.csproj).unwrap();
        let base = format!("{}/p&amp;q &lt;1&gt;/Assets", tmp.path().display());
        assert!(text.contains("<TargetFramework>netstandard2.1</TargetFramework>"));
        assert!(text.contains("<EnableDefaultItems>false</EnableDefaultItems>"));
        assert!(text.contains("<LangVersion>9.0</LangVersion>"));
        assert!(
            text.contains("<DefineConstants>$(DefineConstants);UNITY_EDITOR;UNITY_5_3_OR_NEWER;")
        );
        assert!(text.contains(&format!(
            "<Compile Include=\"{base}/**/*.cs\" Exclude=\"{base}/**/*~/**;{base}/**/.*/**;{base}/**/.*\" />"
        )));
        assert!(text.contains("/Packages/**/*.cs\""));
        assert!(text.contains(&format!(
            "<Reference Include=\"{}/6000.0.9f1/Unity.app/Contents/Managed/UnityEngine/*.dll\" />",
            hub.display()
        )));

        // A missing editor: no Reference, and the version is reported.
        let missing = UnityLocations {
            hub_editor_dir: tmp.path().join("none"),
            home: None,
        };
        let done = synthesize(&project, &out, 0, &missing).unwrap();
        assert_eq!(done.missing_editor.as_deref(), Some("6000.0.9f1"));
        assert!(
            !std::fs::read_to_string(&done.csproj)
                .unwrap()
                .contains("<Reference")
        );
    }

    #[test]
    fn msbuild_syntax_in_a_path_is_escaped() {
        assert_eq!(
            msbuild_path(Path::new("/a;b%c$(d)@e*f?g")),
            "/a%3Bb%25c%24(d)%40e%2Af%3Fg"
        );
    }

    #[test]
    fn an_unreadable_version_adds_no_reference_and_no_missing_editor() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("p");
        unity_project(&project, "6000.0.9f1");
        std::fs::write(
            project.join("ProjectSettings/ProjectVersion.txt"),
            "garbage",
        )
        .unwrap();
        let locations = UnityLocations {
            hub_editor_dir: tmp.path().join("hub"),
            home: None,
        };
        let done = synthesize(&project, &tmp.path().join("out"), 0, &locations).unwrap();
        assert_eq!(done.missing_editor, None);
        let text = std::fs::read_to_string(&done.csproj).unwrap();
        assert!(
            text.contains("<DefineConstants>$(DefineConstants);UNITY_EDITOR</DefineConstants>")
        );
        assert!(!text.contains("<Reference"));
    }
}
