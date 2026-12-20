//! Display languages and the Rust-side dictionary (docs/design.md §44
//! "表示の言語").
//!
//! The server decides the language ([`UiLanguage::resolve`]); the app's menu
//! and the other clients only use what it decided.

use serde::{Deserialize, Serialize};

/// A language the UI can be shown in. Add a language by adding a variant,
/// listing it in [`Lang::ALL`], and giving every `messages!` entry a field
/// for it (the compiler rejects an entry that lacks one).
///
/// `messages!` accepts `Variant("dotted.key") { en: "…", ja: "…" }` entries;
/// it expands each to a `Message` variant and a `match` arm in `key` and
/// `text`. A new language therefore also needs a `<code>: "…"` field in the
/// macro pattern and a `Lang::<Variant> => …` arm in its `text` expansion, and
/// [`Lang::code`] (and [`Lang::from_locale`]'s matching, which goes through
/// it) must return the new code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum Lang {
    #[default]
    #[serde(rename = "en")]
    En,
    #[serde(rename = "ja")]
    Ja,
}

impl Lang {
    /// Every language, in the order the dictionaries list them.
    pub const ALL: [Lang; 2] = [Lang::En, Lang::Ja];

    /// The language code used in settings, JSON and dictionaries.
    pub fn code(self) -> &'static str {
        match self {
            Lang::En => "en",
            Lang::Ja => "ja",
        }
    }

    /// The language a locale string such as `ja-JP` or `en_US` means; any
    /// language without a dictionary (or an empty string) is English.
    pub fn from_locale(locale: &str) -> Lang {
        let primary = locale
            .trim()
            .split(['-', '_', '.', '@'])
            .next()
            .unwrap_or("");
        Lang::ALL
            .into_iter()
            .find(|l| primary.eq_ignore_ascii_case(l.code()))
            .unwrap_or(Lang::En)
    }

    /// The language of the OS, asked on every call (never cached): the head
    /// of the preferred languages, English when it cannot be read.
    pub fn from_os() -> Lang {
        sys_locale::get_locale()
            .map(|l| Lang::from_locale(&l))
            .unwrap_or(Lang::En)
    }
}

/// The `ui_language` setting (docs/design.md §44 "言語の決め方").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum UiLanguage {
    /// Follow the OS.
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "en")]
    En,
    #[serde(rename = "ja")]
    Ja,
}

impl UiLanguage {
    /// The setting's value as stored and sent.
    pub fn as_str(self) -> &'static str {
        match self {
            UiLanguage::Auto => "auto",
            UiLanguage::En => "en",
            UiLanguage::Ja => "ja",
        }
    }

    /// Parses a stored value; `None` for anything unknown.
    pub fn parse(s: &str) -> Option<UiLanguage> {
        match s {
            "auto" => Some(UiLanguage::Auto),
            "en" => Some(UiLanguage::En),
            "ja" => Some(UiLanguage::Ja),
            _ => None,
        }
    }

    /// The language actually used; `Auto` asks the OS now.
    pub fn resolve(self) -> Lang {
        self.resolve_with(Lang::from_os)
    }

    /// [`resolve`](Self::resolve) with the OS lookup injected, called only
    /// for `Auto`.
    pub fn resolve_with(self, os: impl FnOnce() -> Lang) -> Lang {
        match self {
            UiLanguage::Auto => os(),
            UiLanguage::En => Lang::En,
            UiLanguage::Ja => Lang::Ja,
        }
    }
}

/// The `voice_language` setting: the language the chat's voice input listens for
/// (docs/design.md §82 「作りの分担」). Never an automatic detection of what was said:
/// `Auto` follows the display language.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum VoiceLanguage {
    /// The display language ([`UiLanguage::resolve`]).
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "en")]
    En,
    #[serde(rename = "ja")]
    Ja,
}

impl VoiceLanguage {
    /// The setting's value as stored and sent.
    pub fn as_str(self) -> &'static str {
        match self {
            VoiceLanguage::Auto => "auto",
            VoiceLanguage::En => "en",
            VoiceLanguage::Ja => "ja",
        }
    }

    /// Parses a stored value; `None` for anything unknown.
    pub fn parse(s: &str) -> Option<VoiceLanguage> {
        match s {
            "auto" => Some(VoiceLanguage::Auto),
            "en" => Some(VoiceLanguage::En),
            "ja" => Some(VoiceLanguage::Ja),
            _ => None,
        }
    }

    /// The language to listen for; `Auto` is `display` (the resolved display language).
    pub fn resolve(self, display: Lang) -> Lang {
        match self {
            VoiceLanguage::Auto => display,
            VoiceLanguage::En => Lang::En,
            VoiceLanguage::Ja => Lang::Ja,
        }
    }
}

/// The `{name}` placeholders of a dictionary string, in order of appearance
/// (duplicates kept).
pub fn placeholders(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        let after = &rest[open + 1..];
        match after.find('}') {
            Some(close) => {
                out.push(&after[..close]);
                rest = &after[close + 1..];
            }
            None => break,
        }
    }
    out
}

/// Replaces each `{name}` in `text` with its value from `params`; a
/// placeholder without a value is left as it is. The text is scanned once, so a
/// `{…}` inside a value is never replaced.
pub fn fill(text: &str, params: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            rest = &rest[open..];
            break;
        };
        let name = &after[..close];
        match params.iter().find(|(n, _)| *n == name) {
            Some((_, value)) => out.push_str(value),
            None => out.push_str(&rest[open..open + close + 2]),
        }
        rest = &after[close + 1..];
    }
    out.push_str(rest);
    out
}

/// Declares the dictionary: an enum with one variant per entry, `ALL`,
/// `key` and `text`. Every entry must give every language's text.
macro_rules! messages {
    ($( $variant:ident($key:literal) { en: $en:literal, ja: $ja:literal $(,)? } ),* $(,)?) => {
        /// A dictionary entry.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum Message {
            $( $variant, )*
        }

        impl Message {
            /// Every entry, in definition order.
            pub const ALL: &'static [Message] = &[ $( Message::$variant, )* ];

            /// The dotted key (docs/design.md §44), the same as in the table.
            pub fn key(self) -> &'static str {
                match self { $( Message::$variant => $key, )* }
            }

            /// The text in `lang`, placeholders unfilled.
            pub fn text(self, lang: Lang) -> &'static str {
                match self {
                    $( Message::$variant => match lang {
                        Lang::En => $en,
                        Lang::Ja => $ja,
                    }, )*
                }
            }

            /// The variant's name, as written in the `messages!` entry.
            pub fn name(self) -> &'static str {
                match self { $( Message::$variant => stringify!($variant), )* }
            }

            /// The text in `lang` with `{name}` placeholders filled from
            /// `params`. Every placeholder of the text must be supplied
            /// (checked in debug builds, to catch typos in tests).
            pub fn format(self, lang: Lang, params: &[(&str, &str)]) -> String {
                let text = self.text(lang);
                debug_assert!(
                    placeholders(text)
                        .iter()
                        .all(|p| params.iter().any(|(n, _)| n == p)),
                    "{}: a placeholder of {text:?} is missing from params",
                    self.key()
                );
                fill(text, params)
            }
        }
    };
}

messages! {
    MenuAppAbout("menu.app.about") { en: "About {name}", ja: "{name}について" },
    MenuAppCheckUpdates("menu.app.checkUpdates") { en: "Check for Updates…", ja: "アップデートを確認…" },
    MenuAppDownloadingUpdate("menu.app.downloadingUpdate") { en: "Downloading Update…", ja: "アップデートをダウンロード中…" },
    MenuAppOpenAtLogin("menu.app.openAtLogin") { en: "Open at Login", ja: "ログイン時に開く" },
    MenuAppLanguage("menu.app.language") { en: "Language", ja: "言語" },
    MenuAppLanguageAuto("menu.app.language.auto") { en: "Auto", ja: "自動" },
    MenuAppServices("menu.app.services") { en: "Services", ja: "サービス" },
    MenuAppHide("menu.app.hide") { en: "Hide {name}", ja: "{name}を隠す" },
    MenuAppHideOthers("menu.app.hideOthers") { en: "Hide Others", ja: "ほかを隠す" },
    MenuAppQuit("menu.app.quit") { en: "Quit {name}", ja: "{name}を終了" },
    MenuFile("menu.file") { en: "File", ja: "ファイル" },
    MenuFileCloseWindow("menu.file.closeWindow") { en: "Close Window", ja: "ウィンドウを閉じる" },
    MenuFileExit("menu.file.exit") { en: "Exit", ja: "終了" },
    MenuEdit("menu.edit") { en: "Edit", ja: "編集" },
    MenuEditUndo("menu.edit.undo") { en: "Undo", ja: "取り消す" },
    MenuEditRedo("menu.edit.redo") { en: "Redo", ja: "やり直す" },
    MenuEditCut("menu.edit.cut") { en: "Cut", ja: "カット" },
    MenuEditCopy("menu.edit.copy") { en: "Copy", ja: "コピー" },
    MenuEditPaste("menu.edit.paste") { en: "Paste", ja: "ペースト" },
    MenuEditSelectAll("menu.edit.selectAll") { en: "Select All", ja: "すべてを選択" },
    MenuView("menu.view") { en: "View", ja: "表示" },
    MenuViewActualSize("menu.view.actualSize") { en: "Actual Size", ja: "実際のサイズ" },
    MenuViewZoomIn("menu.view.zoomIn") { en: "Zoom In", ja: "拡大" },
    MenuViewZoomOut("menu.view.zoomOut") { en: "Zoom Out", ja: "縮小" },
    MenuViewFullscreen("menu.view.fullscreen") { en: "Toggle Full Screen", ja: "フルスクリーンにする" },
    MenuSession("menu.session") { en: "Session", ja: "セッション" },
    MenuSessionClose("menu.session.close") { en: "Close Session", ja: "セッションを閉じる" },
    MenuWindow("menu.window") { en: "Window", ja: "ウィンドウ" },
    MenuWindowMinimize("menu.window.minimize") { en: "Minimize", ja: "最小化" },
    MenuWindowZoom("menu.window.zoom") { en: "Zoom", ja: "拡大/縮小" },
    MenuWindowOpenDevelopInNewWindow("menu.window.openDevelopInNewWindow") { en: "Open Develop in New Window", ja: "Developを新しいウィンドウで開く" },
    MenuWindowOpenReviewInNewWindow("menu.window.openReviewInNewWindow") { en: "Open Review in New Window", ja: "Reviewを新しいウィンドウで開く" },
    MenuWindowCloseWindow("menu.window.closeWindow") { en: "Close Window", ja: "ウィンドウを閉じる" },
    MenuHelp("menu.help") { en: "Help", ja: "ヘルプ" },
    MenuHelpChromeExtension("menu.help.chromeExtension") { en: "Chrome Extension", ja: "Chrome拡張" },
    MenuHelpThirdPartyLicenses("menu.help.thirdPartyLicenses") { en: "Third-Party Licenses", ja: "サードパーティのライセンス" },
    MenuHelpLicenseAgreement("menu.help.licenseAgreement") { en: "License Agreement", ja: "使用許諾契約書" },
    MenuHelpPrivacyPolicy("menu.help.privacyPolicy") { en: "Privacy Policy", ja: "プライバシーポリシー" },
    DialogFatalMigrateFailed("dialog.fatal.migrateFailed") { en: "serpiff failed to migrate the data of the previous version:\n{error}", ja: "前の版のデータを移行できませんでした。\n{error}" },
    DialogFatalLoadConfigFailed("dialog.fatal.loadConfigFailed") { en: "serpiff failed to load its configuration:\n{error}", ja: "設定を読み込めませんでした。\n{error}" },
    DialogFatalTokenFailed("dialog.fatal.tokenFailed") { en: "serpiff failed to generate a startup token:\n{error}", ja: "起動用のトークンを生成できませんでした。\n{error}" },
    DialogFatalServerStopped("dialog.fatal.serverStopped") { en: "serpiff's server stopped unexpectedly:\n{error}", ja: "serpiffのサーバーが予期せず停止しました。\n{error}" },
    DialogFatalInvalidWindowUrl("dialog.fatal.invalidWindowUrl") { en: "serpiff built an invalid window URL: {error}", ja: "ウィンドウのURLを正しく作れませんでした（{error}）" },
    DialogFatalOpenWindowFailed("dialog.fatal.openWindowFailed") { en: "serpiff failed to open its window:\n{error}", ja: "ウィンドウを開けませんでした。\n{error}" },
    DialogFatalSeeLog("dialog.fatal.seeLog") { en: "See the log for details:\n{path}", ja: "詳しくはログを確認してください：\n{path}" },
    SerpNotRunning("serp.notRunning") { en: "serpiff is not running. Start the serpiff app (or serpiffd serve).", ja: "serpiffが動いていません。serpiffのアプリ（またはserpiffd serve）を起動してください" },
    SerpNotRunningOutsideApp("serp.notRunning.outsideApp") { en: "serpiff is not running. Start the serpiff app (or serpiffd serve). (serp is not inside an installed app, so it did not launch one.)", ja: "serpiffが動いていません。serpiffのアプリ（またはserpiffd serve）を起動してください。serpはインストールされたアプリの中にないため、アプリを起動しませんでした" },
    SerpNotRunningDisabled("serp.notRunning.disabled") { en: "serpiff is not running. Start the serpiff app (or serpiffd serve). (Starting the app is turned off by SERPIFF_NO_AUTOSTART=1.)", ja: "serpiffが動いていません。serpiffのアプリ（またはserpiffd serve）を起動してください。アプリの起動はSERPIFF_NO_AUTOSTART=1で無効になっています" },
    SerpStartStarting("serp.start.starting") { en: "Starting serpiff...", ja: "serpiffを起動しています..." },
    SerpStartFailed("serp.start.failed") { en: "cannot start serpiff: {error}", ja: "serpiffを起動できませんでした（{error}）" },
    SerpStartTimeout("serp.start.timeout") { en: "serpiff did not start within {seconds}s", ja: "serpiffが{seconds}秒以内に起動しませんでした" },
    SerpStartOpenFailed("serp.start.openFailed") { en: "`open {path}` failed: {status}", ja: "`open {path}`が失敗しました（{status}）" },
    SerpHttpBuildFailed("serp.http.buildFailed") { en: "cannot build the HTTP client: {error}", ja: "HTTPクライアントを作れませんでした（{error}）" },
    SerpHttpRequestFailed("serp.http.requestFailed") { en: "request failed: {error}", ja: "リクエストが失敗しました（{error}）" },
    SerpHttpReadFailed("serp.http.readFailed") { en: "reading the response failed: {error}", ja: "レスポンスを読み取れませんでした（{error}）" },
    SerpHttpUnexpectedResponse("serp.http.unexpectedResponse") { en: "unexpected response from {path}: {error}", ja: "{path}のレスポンスが想定外です（{error}）" },
    SerpHttpAnswered("serp.http.answered") { en: "the server answered {status}", ja: "サーバーが{status}を返しました" },
    SerpApiMismatch("serp.api.mismatch") { en: "serp (API {serpApi}) does not match the running serpiff (API {serverApi}).", ja: "serp（API{serpApi}）と動いているserpiff（API{serverApi}）が一致しません" },
    SerpApiOlder("serp.api.older") { en: "The running serpiff is older than this serp.", ja: "動いているserpiffがこのserpより古いです" },
    SerpApiUseInside("serp.api.useInside") { en: "{head} Use the serp inside the running app: {path}", ja: "{head}。動いているアプリの中のserpを使ってください：{path}" },
    SerpConsentRequired("serp.consent.required") { en: "Agree to the License Agreement and the Privacy Policy in the serpiff app", ja: "serpiffのアプリで使用許諾契約書とプライバシーポリシーに同意してください" },
    SerpCwdReadFailed("serp.cwd.readFailed") { en: "cannot read the current directory: {error}", ja: "カレントディレクトリを読み取れませんでした（{error}）" },
    SerpRuntimeFailed("serp.runtime.failed") { en: "cannot start the async runtime: {error}", ja: "非同期ランタイムを起動できませんでした（{error}）" },
    SerpStatusTimeout("serp.status.timeout") { en: "serpiff did not answer within {seconds}s", ja: "serpiffが{seconds}秒以内に応答しませんでした" },
    SerpTargetInvalidId("serp.target.invalidId") { en: "invalid session id `{target}`", ja: "セッションID`{target}`は正しくありません" },
    SerpTargetBranchHint("serp.target.branchHint") { en: " (for a branch named `{target}`, add `--type branch`)", ja: "（`{target}`というブランチなら、`--type branch`を付けてください）" },
    SerpTargetBaseOnly("serp.target.baseOnly") { en: "invalid target `{target}`: the base is only used by `session add`; name the session by its branch `{head}`", ja: "対象`{target}`は正しくありません。baseを使うのは`session add`だけです。セッションはブランチ`{head}`で指定してください" },
    SerpTargetTwoDots("serp.target.twoDots") { en: "invalid branch target `{target}`: serpiff compares against the merge-base, so write `<base>...<head>` (three dots)", ja: "ブランチの対象`{target}`は正しくありません。serpiffはmerge-baseと比べるので、`<base>...<head>`（ドット3つ）と書いてください" },
    SerpTargetEmptyBranch("serp.target.emptyBranch") { en: "branch name is empty", ja: "ブランチ名が空です" },
    SerpTargetEmptySide("serp.target.emptySide") { en: "invalid branch target `{target}`: expected `<base>...<head>` with both sides non-empty", ja: "ブランチの対象`{target}`は正しくありません。`<base>...<head>`の両側を空にしないでください" },
    SerpTargetDots("serp.target.dots") { en: "invalid branch target `{target}`: write `<base>...<head>` with exactly three dots", ja: "ブランチの対象`{target}`は正しくありません。`<base>...<head>`はドットをちょうど3つで書いてください" },
    SerpTargetDotsOnce("serp.target.dotsOnce") { en: "invalid branch target `{target}`: `...` may appear only once", ja: "ブランチの対象`{target}`は正しくありません。`...`は1回しか書けません" },
    SerpTargetInvalidPr("serp.target.invalidPr") { en: "invalid pull request target `{target}`: expected `1`, `#1`, `<repo>#1` or a pull request URL", ja: "Pull Requestの対象`{target}`は正しくありません。`1`、`#1`、`<repo>#1`、Pull RequestのURLのいずれかで書いてください" },
    SerpTargetInvalidPrUrl("serp.target.invalidPrUrl") { en: "invalid pull request URL `{target}`: expected https://github.com/<owner>/<name>/pull/<n>", ja: "Pull RequestのURL`{target}`は正しくありません。https://github.com/<owner>/<name>/pull/<n>の形で書いてください" },
    SerpTargetUnexpected("serp.target.unexpected") { en: "unexpected target", ja: "対象が想定外です" },
    SerpWorktreeEmpty("serp.worktree.empty") { en: "invalid --worktree value: the path is empty", ja: "--worktreeの値が正しくありません。パスが空です" },
    SerpWorktreeReserved("serp.worktree.reserved") { en: "invalid --worktree value `{value}`: values starting with `:` are reserved (`:managed` is the only one); write a directory that starts with `:` as `./{value}`", ja: "--worktreeの値`{value}`は正しくありません。`:`で始まる値は予約されています（使えるのは`:managed`だけ）。`:`で始まるディレクトリは`./{value}`と書いてください" },
    SerpPathNoHome("serp.path.noHome") { en: "cannot expand `{path}`: the home directory is unknown", ja: "`{path}`を展開できません（ホームディレクトリが分かりません）" },
    SerpPathNotUtf8("serp.path.notUtf8") { en: "path is not valid UTF-8: {path}", ja: "パスがUTF-8として正しくありません：{path}" },
    SerpPathNotWorktree("serp.path.notWorktree") { en: "{path} is not inside a git worktree", ja: "{path}はgitのワークツリーの中にありません" },
    SerpPathDetached("serp.path.detached") { en: "The worktree is not on a branch (detached HEAD).", ja: "ワークツリーでブランチがチェックアウトされていません（detached HEAD）" },
    SerpPathNotRegistered("serp.path.notRegistered") { en: "{path} is not a registered repository. Run `serp session add` on it first", ja: "{path}は登録されたリポジトリではありません。先に`serp session add`を実行してください" },
    SerpPathNoClone("serp.path.noClone") { en: "the repository of {path} has no `.git` of a clone to register (bare or a submodule): {common}", ja: "{path}のリポジトリに登録できるクローンの`.git`がありません（bareまたはサブモジュール）：{common}" },
    SerpGitRunFailed("serp.git.runFailed") { en: "cannot run git: {error}", ja: "gitを実行できませんでした（{error}）" },
    SerpRepoRegisteredNote("serp.repo.registeredNote") { en: "Registered {name}: {path}", ja: "{name}を登録しました：{path}" },
    SerpRepoAdded("serp.repo.added") { en: "Registered {name} (id {id}) at {path}", ja: "{name}を登録しました（ID{id}）：{path}" },
    SerpRepoAlreadyAdded("serp.repo.alreadyAdded") { en: "Already registered: {name} (id {id}) at {path}", ja: "{name}は登録済みです（ID{id}）：{path}" },
    SerpRepoUnexpectedResponse("serp.repo.unexpectedResponse") { en: "unexpected repo response: {error}", ja: "リポジトリのレスポンスが想定外です（{error}）" },
    SerpRepoHasSessions("serp.repo.hasSessions") { en: "{name} has {count} sessions; removing it deletes them too. Run again with --force", ja: "{name}にはセッションが{count}件あります。削除するとセッションも削除されます。--forceを付けてもう一度実行してください" },
    SerpRepoRemoved("serp.repo.removed") { en: "Removed {name} ({count} sessions deleted; the clone is untouched)", ja: "リポジトリ{name}を削除しました（セッション{count}件も削除。クローンはそのままです）" },
    SerpKindPr("serp.kind.pr") { en: "PR #{number}", ja: "PR #{number}" },
    SerpKindBranch("serp.kind.branch") { en: "branch {name}", ja: "ブランチ{name}" },
    SerpSessionNotFound("serp.session.notFound") { en: "no session for {label} in {repo}", ja: "{repo}に{label}のセッションがありません" },
    SerpSessionNotFoundHint("serp.session.notFoundHint") { en: " (a session switched to its pull request is named by the PR number)", ja: "（Pull Requestに切り替わったセッションはPRの番号で指定します）" },
    SerpSessionIdCannotAdd("serp.session.idCannotAdd") { en: "a session id cannot be added", ja: "セッションIDは追加できません" },
    SerpSessionUsingWorktree("serp.session.usingWorktree") { en: "Using the existing worktree of {name}: {shown}", ja: "{name}の既存のワークツリーを使います：{shown}" },
    SerpSessionBaseNote("serp.session.baseNote") { en: "note: the existing session compares against `{current}`, not `{base}` (the base is not changed)", ja: "注：既存のセッションは`{base}`ではなく`{current}`と比べています（baseは変更しません）" },
    SerpSessionCreated("serp.session.created") { en: "Created session {id}: {label} in {repo}", ja: "セッション{id}を作成しました：{label}（{repo}）" },
    SerpSessionAlreadyExists("serp.session.alreadyExists") { en: "Already exists: session {id}: {label} in {repo}", ja: "セッション{id}は作成済みです：{label}（{repo}）" },
    SerpSessionNoId("serp.session.noId") { en: "the server's session has no id", ja: "サーバーが返したセッションにIDがありません" },
    SerpSessionUnexpectedList("serp.session.unexpectedList") { en: "unexpected sessions response", ja: "セッション一覧のレスポンスが想定外です" },
    SerpSessionUnexpectedRow("serp.session.unexpectedRow") { en: "unexpected session response: {error}", ja: "セッションのレスポンスが想定外です（{error}）" },
    SerpSessionNoSessionId("serp.session.noSessionId") { en: "no session with id {id}", ja: "ID{id}のセッションがありません" },
    SerpSessionNoWorktreeSession("serp.session.noWorktreeSession") { en: "no session for the worktree {path} (branch {branch}) in {repo}", ja: "{repo}にワークツリー{path}（ブランチ{branch}）のセッションがありません" },
    SerpSessionRefreshed("serp.session.refreshed") { en: "Refreshed session {id}: {old} -> {new}", ja: "セッション{id}を更新しました：{old} -> {new}" },
    SerpSessionBaseRefreshed("serp.session.baseRefreshed") { en: "Refreshed session {id}: the base moved, so the diff was updated", ja: "セッション{id}を更新しました：baseが進んだため差分を更新しました" },
    SerpSessionUpToDate("serp.session.upToDate") { en: "Session {id} is up to date", ja: "セッション{id}は最新です" },
    SerpSessionUnexpectedProgress("serp.session.unexpectedProgress") { en: "unexpected progress response", ja: "進捗のレスポンスが想定外です" },
    SerpSessionRemoved("serp.session.removed") { en: "Removed session {id}: {label}", ja: "セッション{id}を削除しました：{label}" },
    SerpOpenOpening("serp.open.opening") { en: "Opening in serpiff…", ja: "serpiffで開いています…" },
    SerpOpenOpened("serp.open.opened") { en: "Opened session {id}", ja: "セッション{id}を開きました" },
    SerpOpenNoId("serp.open.noId") { en: "the server's open request has no id", ja: "サーバーが返したセッションを開く要求にIDがありません" },
    SerpOpenFailedDefault("serp.open.failedDefault") { en: "the server could not open the session", ja: "サーバーがセッションを開けませんでした" },
    SerpOpenUnexpectedState("serp.open.unexpectedState") { en: "unexpected state of the open request: {state}", ja: "セッションを開く要求の状態が想定外です：{state}" },
    SerpOpenStateNone("serp.open.stateNone") { en: "(none)", ja: "（なし）" },
    SerpOpenBrowserFailed("serp.open.browserFailed") { en: "cannot open the browser: {error}", ja: "ブラウザを開けませんでした（{error}）" },
    SerpFrontOpenFailed("serp.front.openFailed") { en: "warning: `open -a {path}` failed: {status}", ja: "警告：`open -a {path}`が失敗しました（{status}）" },
    SerpFrontRunFailed("serp.front.runFailed") { en: "warning: cannot run `open`: {error}", ja: "警告：`open`を実行できませんでした（{error}）" },
    SerpResolveInvalidRepo("serp.resolve.invalidRepo") { en: "invalid repository `{spec}`: expected `owner/name` or `name`", ja: "リポジトリ`{spec}`は正しくありません。`owner/name`または`name`で書いてください" },
    SerpResolveNotRegistered("serp.resolve.notRegistered") { en: "repository `{spec}` is not registered. Run `serp repo add <path>` in its clone", ja: "リポジトリ`{spec}`は登録されていません。そのクローンの中で`serp repo add <path>`を実行してください" },
    SerpResolveAmbiguous("serp.resolve.ambiguous") { en: "`{spec}` matches more than one repository; use owner/name:", ja: "`{spec}`に一致するリポジトリが複数あります。owner/nameで指定してください：" },
    SerpResolveNotInGitRepo("serp.resolve.notInGitRepo") { en: "{path} is not inside a git repository. Name the repository in the target (e.g. <repo>#1) or use -C <path>", ja: "{path}はgitのリポジトリの中にありません。対象にリポジトリを書く（例：<repo>#1）か、-C <path>を使ってください" },
    SerpResolveDirNotRegistered("serp.resolve.dirNotRegistered") { en: "{path} is not a registered repository. Run `serp repo add` there first", ja: "{path}は登録されたリポジトリではありません。先にそこで`serp repo add`を実行してください" },
    SerpResolveNoOpenPr("serp.resolve.noOpenPr") { en: "no open pull request for {branch} in {repo}", ja: "{repo}に{branch}のオープンなPull Requestがありません" },
    SerpResolveLookupFailed("serp.resolve.lookupFailed") { en: "could not look up the pull request of {branch} ({message})", ja: "{branch}のPull Requestを調べられませんでした（{message}）" },
    SerpResolveLookupNote("serp.resolve.lookupNote") { en: "note: could not look up the pull request of {branch} ({message}); creating a branch session", ja: "注：{branch}のPull Requestを調べられませんでした（{message}）。ブランチのセッションを作ります" },
    SerpWorktreeCreating("serp.worktree.creating") { en: "Creating the worktree…", ja: "ワークツリーを作っています…" },
    SerpWorktreeCreated("serp.worktree.created") { en: "Created worktree {name} ({branch}): {path}", ja: "ワークツリー{name}（{branch}）を作成しました：{path}" },
    SerpWorktreeAdded("serp.worktree.added") { en: "Added worktree {name} ({branch}): {path}", ja: "ワークツリー{name}（{branch}）を加えました：{path}" },
    SerpWorktreeAlreadyExists("serp.worktree.alreadyExists") { en: "Already exists: worktree {name} ({branch}): {path}", ja: "ワークツリー{name}（{branch}）は追加済みです：{path}" },
    SerpWorktreeOpening("serp.worktree.opening") { en: "Opening in serpiff (Develop)…", ja: "serpiffで開いています（Develop）…" },
    SerpWorktreeOpened("serp.worktree.opened") { en: "Opened worktree {name} (Develop)", ja: "ワークツリー{name}を開きました（Develop）" },
    SerpWorktreeRemoved("serp.worktree.removed") { en: "Removed worktree {name} ({branch})", ja: "ワークツリー{name}（{branch}）を削除しました" },
    SerpWorktreeNoteSessionOnly("serp.worktree.noteSessionOnly") { en: "note: only the session was removed; the folder and the branch were kept: {path}", ja: "注：セッションだけを削除しました。フォルダとブランチはそのままです：{path}" },
    SerpWorktreeNoteFetchFailed("serp.worktree.noteFetchFailed") { en: "note: could not fetch {ref}; used the copy at hand", ja: "注：{ref}を取得できなかったので、手元のものを使いました" },
    SerpWorktreeNoteKeptBranch("serp.worktree.noteKeptBranch") { en: "note: kept the branch {branch} (it has commits that are not pushed)", ja: "注：ブランチ{branch}は残しました（pushしていないコミットがあります）" },
    SerpWorktreeNoteBranchDeleteFailed("serp.worktree.noteBranchDeleteFailed") { en: "note: could not delete the branch {branch}: {message}", ja: "注：ブランチ{branch}を削除できませんでした（{message}）" },
    SerpWorktreeNoteCloneMissing("serp.worktree.noteCloneMissing") { en: "note: the clone cannot be opened, so only the session was removed; the worktree and the branch were not touched", ja: "注：クローンを開けないので、セッションだけを削除しました。ワークツリーとブランチには触れていません" },
    SerpWorktreeNoteNotAWorktree("serp.worktree.noteNotAWorktree") { en: "note: {path} is not a worktree of the clone any more, so only the session was removed", ja: "注：{path}はクローンのワークツリーではなくなっているので、セッションだけを削除しました" },
    SerpWorktreeNoName("serp.worktree.noName") { en: "cannot make a worktree name from the branch `{branch}`; pass --name", ja: "ブランチ`{branch}`からワークツリーの名前を作れません。--nameで指定してください" },
    SerpWorktreePathOptions("serp.worktree.pathOptions") { en: "--base and --name are for a new branch; they do not apply to a path", ja: "--baseと--nameは新しいブランチ用です。パスには使えません" },
    SerpWorktreePathNotRegistered("serp.worktree.pathNotRegistered") { en: "{path} is not in a registered repository. Run `serp repo add` in its clone first", ja: "{path}は登録されたリポジトリの中にありません。先にそのクローンで`serp repo add`を実行してください" },
    SerpWorktreeNotInDevelop("serp.worktree.notInDevelop") { en: "{path} is not in the Develop list. Add it with `serp worktree add {path}`", ja: "{path}はDevelopの一覧にありません。`serp worktree add {path}`で加えてください" },
    SerpWorktreeNotFound("serp.worktree.notFound") { en: "no worktree or branch `{target}` in the Develop list. See `serp worktree list`", ja: "Developの一覧に`{target}`というワークツリーもブランチもありません。`serp worktree list`で確かめてください" },
    SerpWorktreeAmbiguous("serp.worktree.ambiguous") { en: "`{target}` matches more than one worktree; use --repo:", ja: "`{target}`に一致するワークツリーが複数あります。--repoで絞ってください：" },
    SerpWorktreeRemoveClone("serp.worktree.removeClone") { en: "{name} is the clone of {repo} itself and cannot be removed. To unregister the repository, use `serp repo remove`", ja: "{name}は{repo}のクローンそのものなので削除できません。リポジトリの登録を外すなら`serp repo remove`を使ってください" },
    SerpWorktreePathExists("serp.worktree.pathExists") { en: "{path} already exists. Choose another name with --name", ja: "{path}は既に存在します。--nameで別の名前を指定してください" },
    SerpWorktreeBranchExists("serp.worktree.branchExists") { en: "the branch `{branch}` was made or checked out elsewhere after it was looked at. Run the command again", ja: "ブランチ`{branch}`は、確かめた後に別の場所で作られたか、チェックアウトされました。もう一度実行してください" },
    SerpWorktreeBranchExistsOld("serp.worktree.branchExistsOld") { en: "the branch `{branch}` already exists, or another worktree uses it. Choose another branch name, or run `serp worktree add <path>` on a worktree that has it checked out", ja: "ブランチ`{branch}`は既にあるか、別のワークツリーが使っています。別のブランチ名にするか、そのブランチをチェックアウトしたワークツリーに`serp worktree add <path>`を実行してください" },
    SerpWorktreeNoteBaseIgnored("serp.worktree.noteBaseIgnored") { en: "note: --base is not used: the branch already exists", ja: "注：ブランチが既にあるので、--baseは使いません" },
    SerpWorktreeNoteNameIgnored("serp.worktree.noteNameIgnored") { en: "note: --name is not used: the branch's existing worktree is used", ja: "注：ブランチのワークツリーが既にあるので、--nameは使いません" },
    SerpWorktreeExistingSession("serp.worktree.existingSession") { en: "the branch already has a session (session {id}) that uses another worktree. Remove it first: `serp session remove {id} --type id`", ja: "そのブランチには別のワークツリーを使うセッション（セッション{id}）が既にあります。先に`serp session remove {id} --type id`で削除してください" },
    SerpWorktreeManaged("serp.worktree.managed") { en: "{path} belongs to the managed worktrees of review sessions, which are cleaned and reused, so it cannot be added", ja: "{path}はレビューのセッションの管理されたワークツリーで、掃除して使い回されるため、加えられません" },
    SerpWorktreeDirty("serp.worktree.dirty") { en: "{path} has uncommitted changes. Run again with --force to remove it anyway", ja: "{path}に未コミットの変更があります。それでも削除するなら--forceを付けてもう一度実行してください" },
    SerpWorktreeDetachedCommits("serp.worktree.detachedCommits") { en: "{path} is on a detached HEAD with commits that are in no branch; removing it loses them. Run again with --force to remove it anyway", ja: "{path}はdetached HEADで、どのブランチにも入っていないコミットがあります。削除すると失われます。それでも削除するなら--forceを付けてもう一度実行してください" },
    SerpWorktreeRemoveRefused("serp.worktree.removeRefused") { en: "git refused to remove {path}: {message}. Run again with --force to remove it anyway", ja: "gitが{path}の削除を断りました（{message}）。それでも削除するなら--forceを付けてもう一度実行してください" },
    SerpWorktreeLocked("serp.worktree.locked") { en: "{path} is locked, and --force does not remove a locked worktree. Run `git worktree unlock {path}` and try again", ja: "{path}はロックされていて、--forceでも削除できません。`git worktree unlock {path}`で外してからもう一度実行してください" },
    SerpWorktreeEmptyName("serp.worktree.emptyName") { en: "invalid --name value: the name is empty", ja: "--nameの値が正しくありません。名前が空です" },
    SerpWorktreeAmbiguousOne("serp.worktree.ambiguousOne") { en: "`{target}` matches more than one worktree:", ja: "`{target}`に一致するワークツリーが複数あります：" },
    SerpWorktreeAmbiguousSame("serp.worktree.ambiguousSame") { en: "to pick one of the worktrees of the same repository, give its path", ja: "同じリポジトリのワークツリーはパスで指定してください" },
    SerpWorktreeOtherRepo("serp.worktree.otherRepo") { en: "{path} is a worktree of {actual}, not of {repo}", ja: "{path}は{repo}ではなく{actual}のワークツリーです" },
    SerpWorktreeUnexpectedResponse("serp.worktree.unexpectedResponse") { en: "unexpected worktree response: {error}", ja: "ワークツリーのレスポンスが想定外です（{error}）" },
    SerpWorktreeClaudeStarting("serp.worktree.claudeStarting") { en: "Starting Claude…", ja: "Claudeを始めています…" },
    SerpWorktreeClaudeStarted("serp.worktree.claudeStarted") { en: "Started Claude ({model}, {mode}): {id}", ja: "Claudeを始めました（{model}、{mode}）：{id}" },
    SerpWorktreePromptOptions("serp.worktree.promptOptions") { en: "--model, --mode and --effort go with --prompt-file", ja: "--modelと--modeと--effortは--prompt-fileと一緒に指定してください" },
    SerpWorktreeInvalidModel("serp.worktree.invalidModel") { en: "invalid --model value `{value}`: use an alias such as opus or a model name", ja: "--modelの値`{value}`は正しくありません。opusなどの別名かモデル名を指定してください" },
    SerpWorktreeInvalidEffort("serp.worktree.invalidEffort") { en: "invalid --effort value `{value}`: one of {efforts}", ja: "--effortの値`{value}`は正しくありません。{efforts}のどれかを指定してください" },
    SerpWorktreeInvalidMode("serp.worktree.invalidMode") { en: "invalid --mode value `{value}`: one of {modes}", ja: "--modeの値`{value}`は正しくありません。{modes}のどれかを指定してください" },
    SerpWorktreePromptReadFailed("serp.worktree.promptReadFailed") { en: "cannot read the prompt from {file}: {error}", ja: "{file}から指示を読めません（{error}）" },
    SerpWorktreeBotIdInvalid("serp.worktree.botIdInvalid") { en: "note: {name}={value} cannot be read as a bot id, so nobody will be told when this conversation stops", ja: "注：{name}={value}はbotのidとして読めないので、この会話が止まっても誰にも知らせません" },
    SerpWorktreePromptEmpty("serp.worktree.promptEmpty") { en: "the prompt in {file} is empty", ja: "{file}の指示が空です" },
    SerpWorktreePromptTooLarge("serp.worktree.promptTooLarge") { en: "the prompt in {file} is larger than 256 KiB", ja: "{file}の指示が256KiBを超えています" },
    SerpWorktreePromptStdin("serp.worktree.promptStdin") { en: "standard input", ja: "標準入力" },
    SerpWorktreePromptStdinHint("serp.worktree.promptStdinHint") { en: "Reading the prompt from standard input; end it with Ctrl-D", ja: "標準入力から指示を読んでいます。Ctrl-Dで終わります" },
    SerpWorktreePromptNotUtf8("serp.worktree.promptNotUtf8") { en: "not UTF-8", ja: "UTF-8ではありません" },
    SerpWorktreeClaudeFailed("serp.worktree.claudeFailed") { en: "could not start Claude: {reason}", ja: "Claudeを始められませんでした：{reason}" },
    SerpWorktreeClaudePromptEmpty("serp.worktree.claudePromptEmpty") { en: "the prompt is empty", ja: "指示が空です" },
    SerpWorktreeClaudePromptTooLarge("serp.worktree.claudePromptTooLarge") { en: "the prompt is larger than 256 KiB", ja: "指示が256KiBを超えています" },
    SerpWorktreeClaudeNeedsToken("serp.worktree.claudeNeedsToken") { en: "this serpiff was started without a startup token, which starting Claude needs (`serpiffd serve --token`)", ja: "このserpiffは起動トークン無しで起動されているため、Claudeを始められません（`serpiffd serve --token`で起動してください）" },
    SerpWorktreeClaudeRunning("serp.worktree.claudeRunning") { en: "Claude is already running in this worktree. Stop it in serpiff to start a new conversation", ja: "このワークツリーではClaudeが既に動いています。新しい会話を始めるには、serpiffで止めてください" },
    SerpWorktreeClaudeReplaced("serp.worktree.claudeReplaced") { en: "it was stopped, or another conversation took its place, while it was starting", ja: "始めている間に止められたか、別の会話に置き換わりました" },
    SerpWorktreeClaudeSessionGone("serp.worktree.claudeSessionGone") { en: "the session was removed while Claude was starting", ja: "Claudeを始めている間にセッションが削除されました" },
    SerpWorktreeClaudeExited("serp.worktree.claudeExited") { en: "Claude exited before it started ({message})", ja: "Claudeが始まる前に終了しました（{message}）" },
    SerpWorktreeClaudeTimeout("serp.worktree.claudeTimeout") { en: "Claude did not answer within 30 seconds. It may still be starting; check the chat in serpiff", ja: "Claudeが30秒以内に応答しませんでした。まだ始まっている途中かもしれないので、serpiffのチャットで確かめてください" },
    SerpWorktreeClaudeRetry("serp.worktree.claudeRetry") { en: "The worktree was kept. Write the prompt to a file and run `serp worktree chat {name} --prompt-file <file>` to try again", ja: "ワークツリーは残してあります。指示をファイルに書いて、`serp worktree chat {name} --prompt-file <file>`でやり直してください" },
    ChatResumeContinue("chat.resume.continue") { en: "The app restarted for an update and interrupted you. Continue from where you left off.", ja: "アプリの更新で中断しました。中断したところから続けてください。" },
    ChatResumeContinueQuit("chat.resume.continueQuit") { en: "The app was quit and interrupted you. Continue from where you left off.", ja: "アプリの終了で中断しました。中断したところから続けてください。" },
    PushReviewRequested("push.reviewRequested") { en: "Review requested · {ref}", ja: "レビュー依頼 · {ref}" },
    PushReviewRequestedFrom("push.reviewRequested.from") { en: "from {author}", ja: "{author}から" },
    PushComment("push.comment") { en: "Comment · {ref}", ja: "コメント · {ref}" },
    PushCommentApproved("push.comment.approved") { en: "Approve · {ref}", ja: "Approve · {ref}" },
    PushCommentChangesRequested("push.comment.changesRequested") { en: "Changes requested · {ref}", ja: "変更の依頼 · {ref}" },
    PushCommentReview("push.comment.review") { en: "Review · {ref}", ja: "レビュー · {ref}" },
    PushCommentSomeone("push.comment.someone") { en: "Someone", ja: "誰か" },
    PushCiFailed("push.ci.failed") { en: "CI failed · {ref}", ja: "CIが失敗 · {ref}" },
    PushCiPassed("push.ci.passed") { en: "CI passed · {ref}", ja: "CIが通過 · {ref}" },
    PushTestTitle("push.test.title") { en: "serpiff", ja: "serpiff" },
    PushTestBody("push.test.body") { en: "This is a test notification", ja: "テスト通知です" },
    PushMoreTitle("push.more.title") { en: "serpiff", ja: "serpiff" },
    PushMoreBody("push.more.body") { en: "{count} more", ja: "ほか{count}件" },
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn the_dictionary_has_the_38_menu_entries_and_only_menu_dialog_serp_chat_and_push_keys() {
        let menu = Message::ALL
            .iter()
            .filter(|m| m.key().starts_with("menu."))
            .count();
        assert_eq!(menu, 38);
        let dialog = Message::ALL
            .iter()
            .filter(|m| m.key().starts_with("dialog."))
            .count();
        assert_eq!(dialog, 7);
        let serp = Message::ALL
            .iter()
            .filter(|m| m.key().starts_with("serp."))
            .count();
        assert_eq!(serp, 140);
        assert!(Message::ALL.iter().all(|m| {
            m.key().starts_with("menu.")
                || m.key().starts_with("dialog.")
                || m.key().starts_with("serp.")
                || m.key().starts_with("chat.")
                || m.key().starts_with("push.")
        }));
    }

    #[test]
    fn keys_are_unique() {
        let keys: BTreeSet<_> = Message::ALL.iter().map(|m| m.key()).collect();
        assert_eq!(keys.len(), Message::ALL.len());
    }

    #[test]
    fn every_language_has_the_same_placeholders() {
        for m in Message::ALL {
            let sets: Vec<BTreeSet<&str>> = Lang::ALL
                .iter()
                .map(|l| placeholders(m.text(*l)).into_iter().collect())
                .collect();
            assert!(
                sets.windows(2).all(|w| w[0] == w[1]),
                "{}: placeholders differ between languages",
                m.key()
            );
        }
    }

    #[test]
    fn format_fills_known_placeholders_and_keeps_the_rest() {
        assert_eq!(
            Message::MenuAppAbout.format(Lang::Ja, &[("name", "serpiff")]),
            "serpiffについて"
        );
        assert_eq!(
            Message::MenuAppQuit.format(Lang::En, &[("name", "serpiff")]),
            "Quit serpiff"
        );
        assert_eq!(
            Message::MenuFile.format(Lang::Ja, &[("x", "y")]),
            "ファイル"
        );
    }

    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "missing from params")]
    fn format_rejects_a_missing_placeholder_in_debug_builds() {
        Message::MenuAppHide.format(Lang::En, &[("nam", "x")]);
    }

    #[test]
    fn variant_names_are_the_pascal_case_of_the_keys() {
        for m in Message::ALL {
            let pascal: String = m
                .key()
                .split('.')
                .map(|part| {
                    let mut c = part.chars();
                    c.next()
                        .map(|f| f.to_ascii_uppercase().to_string() + c.as_str())
                        .unwrap_or_default()
                })
                .collect();
            assert_eq!(m.name(), pascal, "{}", m.key());
        }
    }

    #[test]
    fn fill_does_not_look_inside_the_values() {
        assert_eq!(
            fill("{a} and {b}", &[("a", "{b}"), ("b", "x{a}")]),
            "{b} and x{a}"
        );
        assert_eq!(fill("{a} {c} {", &[("a", "1")]), "1 {c} {");
        assert_eq!(fill("no braces", &[("a", "1")]), "no braces");
        assert_eq!(fill("{a}{a}", &[("a", "ab")]), "abab");
    }

    #[test]
    fn placeholders_lists_names_in_order() {
        assert_eq!(placeholders("{a} and {b}"), vec!["a", "b"]);
        assert!(placeholders("none").is_empty());
        assert!(placeholders("open { only").is_empty());
    }

    #[test]
    fn locale_strings_map_to_languages() {
        for (s, want) in [
            ("ja-JP", Lang::Ja),
            ("ja", Lang::Ja),
            ("ja_JP.UTF-8", Lang::Ja),
            ("JA-jp", Lang::Ja),
            ("en-US", Lang::En),
            ("en", Lang::En),
            ("zh-Hans", Lang::En),
            ("jam", Lang::En),
            ("", Lang::En),
        ] {
            assert_eq!(Lang::from_locale(s), want, "{s:?}");
        }
    }

    #[test]
    fn ui_language_resolves_explicit_values_without_the_os() {
        assert_eq!(UiLanguage::En.resolve(), Lang::En);
        assert_eq!(UiLanguage::Ja.resolve(), Lang::Ja);
        assert_eq!(UiLanguage::Auto.resolve_with(|| Lang::Ja), Lang::Ja);
        assert_eq!(UiLanguage::Auto.resolve_with(|| Lang::En), Lang::En);
        // An explicit choice never asks the OS.
        assert_eq!(
            UiLanguage::En.resolve_with(|| panic!("asked the OS")),
            Lang::En
        );
    }

    #[test]
    fn serde_uses_lowercase_codes() {
        assert_eq!(serde_json::to_string(&Lang::Ja).unwrap(), "\"ja\"");
        assert_eq!(
            serde_json::to_string(&UiLanguage::Auto).unwrap(),
            "\"auto\""
        );
        assert_eq!(
            serde_json::from_str::<UiLanguage>("\"ja\"").unwrap(),
            UiLanguage::Ja
        );
        assert!(serde_json::from_str::<UiLanguage>("\"fr\"").is_err());
        for u in [UiLanguage::Auto, UiLanguage::En, UiLanguage::Ja] {
            assert_eq!(UiLanguage::parse(u.as_str()), Some(u));
        }
        assert_eq!(UiLanguage::parse("fr"), None);
    }
}
