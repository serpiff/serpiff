//! `serp`: a thin client for the running serpiff (docs/design.md §30).

mod client;
mod commands;
mod complete;
mod lang;
mod proc;
mod resolve;
mod target;

use std::path::PathBuf;
use std::process::ExitCode;

use clap::error::ErrorKind;
use clap::{CommandFactory, Parser, Subcommand, ValueEnum};
use clap_complete::CompleteEnv;
use clap_complete::engine::ArgValueCompleter;

use client::{CliError, Client};
use commands::worktree::{AddOptions, PromptOptions};
use commands::{Ctx, Target, TargetType, is_path_shape, parse_target, parse_worktree};
use complete::ShellArg;
use lang::t;
use serpiff_i18n::Message;
use target::RepoRef;

#[derive(Parser)]
#[command(
    name = "serp",
    version,
    about = "Drive the running serpiff from a terminal"
)]
struct Cli {
    /// Run as if started in <PATH> (like `git -C`)
    #[arg(short = 'C', value_name = "PATH", global = true)]
    dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Manage registered repositories
    Repo {
        #[command(subcommand)]
        command: RepoCommand,
    },
    /// Manage review sessions
    Session {
        #[command(subcommand)]
        command: SessionCommand,
    },
    /// Work in worktrees with Claude (the Develop mode)
    Worktree {
        #[command(subcommand)]
        command: WorktreeCommand,
    },
    /// Print a script that sets up Tab completion for a shell
    Completion {
        /// The shell to print the script for
        #[arg(value_enum)]
        shell: ShellArg,
    },
}

#[derive(Subcommand)]
enum RepoCommand {
    /// Register a local clone (default: the current directory)
    Add { path: Option<PathBuf> },
    /// List registered repositories
    List {
        /// Print the server's response as JSON
        #[arg(long)]
        json: bool,
    },
    /// Unregister a repository and delete its sessions (the clone is untouched)
    Remove {
        /// `owner/name` or `name`
        #[arg(add = ArgValueCompleter::new(complete::complete_repo))]
        repo: RepoRef,
        /// Delete the repository even if it still has sessions
        #[arg(long)]
        force: bool,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum AddTypeArg {
    Pr,
    Branch,
}

#[derive(Clone, Copy, ValueEnum)]
enum TargetTypeArg {
    Pr,
    Branch,
    Id,
}

#[derive(Subcommand)]
enum SessionCommand {
    /// Create a session (succeeds if it already exists)
    Add {
        /// PR: `1`, `#1`, `<repo>#1` or a PR URL. Branch: `<head>`, or
        /// `<base>...<head>` to compare against `<base>` (otherwise what
        /// `origin/HEAD` points at, else `origin/main`). Path: a worktree
        /// (starts with `/`, `.` or `~`, or is a Windows path); its branch's
        /// open pull request is used if there is one (else the branch), and
        /// an unregistered repository is registered
        #[arg(add = ArgValueCompleter::new(complete::complete_add_target))]
        target: String,
        /// How to read <target>: `pr` or `branch`. If omitted, `#1`,
        /// `<repo>#1`, a PR URL or a bare number is a PR, a value starting
        /// with `/`, `.` or `~` (or a Windows path) a worktree, anything else
        /// a branch. For a worktree, `pr` makes a PR session (an error if
        /// the branch has no open PR) and `branch` a branch session (the PR
        /// is not looked up)
        #[arg(long = "type", value_enum)]
        ty: Option<AddTypeArg>,
        /// Worktree for a new session: a directory, or `:managed`. Default:
        /// for a branch, its existing worktree if there is one, else a managed
        /// one; for a PR, a managed one. (`:` starts a reserved value; write a
        /// directory starting with `:` as `./:name`)
        #[arg(long, value_name = "PATH|:managed")]
        worktree: Option<String>,
        /// Open the session in serpiff afterwards
        #[arg(long)]
        open: bool,
        /// Print the server's response as JSON
        #[arg(long)]
        json: bool,
    },
    /// List sessions
    List {
        /// Only this repository (`owner/name` or `name`)
        #[arg(long, add = ArgValueCompleter::new(complete::complete_repo))]
        repo: Option<RepoRef>,
        /// Print the server's response as JSON
        #[arg(long)]
        json: bool,
    },
    /// Show a session in serpiff
    Open {
        /// PR: `1`, `#1`, `<repo>#1` or a PR URL. Branch: the branch name.
        /// Path: a worktree (starts with `/`, `.` or `~`, or a Windows path)
        #[arg(add = ArgValueCompleter::new(complete::complete_session_target))]
        target: String,
        /// How to read <target>: `pr`, `branch` or `id`. If omitted, detected
        /// from its shape (a bare number is a PR; a path starting with
        /// `/`, `.` or `~`, or a Windows path, is a worktree; use
        /// `--type id` for an id). A path stays a path with `pr` or `branch`,
        /// and is looked up the same way as without `--type`
        #[arg(long = "type", value_enum)]
        ty: Option<TargetTypeArg>,
    },
    /// Re-resolve a session's head from GitHub / git
    Refresh {
        /// PR: `1`, `#1`, `<repo>#1` or a PR URL. Branch: the branch name.
        /// Path: a worktree (starts with `/`, `.` or `~`, or a Windows path)
        #[arg(add = ArgValueCompleter::new(complete::complete_session_target))]
        target: String,
        /// How to read <target>: `pr`, `branch` or `id`. If omitted, detected
        /// from its shape (a bare number is a PR; a path starting with
        /// `/`, `.` or `~`, or a Windows path, is a worktree; use
        /// `--type id` for an id). A path stays a path with `pr` or `branch`,
        /// and is looked up the same way as without `--type`
        #[arg(long = "type", value_enum)]
        ty: Option<TargetTypeArg>,
    },
    /// Delete a session
    Remove {
        /// PR: `1`, `#1`, `<repo>#1` or a PR URL. Branch: the branch name.
        /// Path: a worktree (starts with `/`, `.` or `~`, or a Windows path)
        #[arg(add = ArgValueCompleter::new(complete::complete_session_target))]
        target: String,
        /// How to read <target>: `pr`, `branch` or `id`. If omitted, detected
        /// from its shape (a bare number is a PR; a path starting with
        /// `/`, `.` or `~`, or a Windows path, is a worktree; use
        /// `--type id` for an id). A path stays a path with `pr` or `branch`,
        /// and is looked up the same way as without `--type`
        #[arg(long = "type", value_enum)]
        ty: Option<TargetTypeArg>,
    },
    /// Print the URL that opens a session in the browser
    ///
    /// The URL may contain serpiff's access token: do not share it.
    Url {
        /// PR: `1`, `#1`, `<repo>#1` or a PR URL. Branch: the branch name.
        /// Path: a worktree (starts with `/`, `.` or `~`, or a Windows path)
        #[arg(add = ArgValueCompleter::new(complete::complete_session_target))]
        target: String,
        /// How to read <target>: `pr`, `branch` or `id`. If omitted, detected
        /// from its shape (a bare number is a PR; a path starting with
        /// `/`, `.` or `~`, or a Windows path, is a worktree; use
        /// `--type id` for an id). A path stays a path with `pr` or `branch`,
        /// and is looked up the same way as without `--type`
        #[arg(long = "type", value_enum)]
        ty: Option<TargetTypeArg>,
        /// Show only Review in the page (no Develop)
        #[arg(long)]
        review_only: bool,
    },
    /// Show how much of a session is Viewed (never starts serpiff)
    Status {
        /// PR: `1`, `#1`, `<repo>#1` or a PR URL. Branch: the branch name.
        /// Path: a worktree (starts with `/`, `.` or `~`, or a Windows path)
        #[arg(add = ArgValueCompleter::new(complete::complete_session_target))]
        target: String,
        /// How to read <target>: `pr`, `branch` or `id`. If omitted, detected
        /// from its shape (a bare number is a PR; a path starting with
        /// `/`, `.` or `~`, or a Windows path, is a worktree; use
        /// `--type id` for an id). A path stays a path with `pr` or `branch`,
        /// and is looked up the same way as without `--type`
        #[arg(long = "type", value_enum)]
        ty: Option<TargetTypeArg>,
        /// Print the `GET /api/sessions/{id}/progress` response as JSON
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum WorktreeCommand {
    /// Create a worktree for a branch, or add an existing one (succeeds if it already exists)
    Add {
        /// A branch (the worktree that has it is used; else it is made from the local or
        /// `origin/` branch, or a new branch is made), or the path of an existing worktree
        /// (starts with `/`, `.` or `~`, or is a Windows path)
        target: String,
        /// The new branch's start point (default: `origin/<the default branch>`). Ignored for a
        /// branch that exists. Not for a path
        #[arg(long, value_name = "REF", add = ArgValueCompleter::new(complete::complete_base))]
        base: Option<String>,
        /// The worktree's directory name (default: the branch with each run of characters
        /// outside `A-Za-z0-9._-` turned into one `-`). Ignored when the branch's worktree
        /// already exists. Not for a path
        #[arg(long)]
        name: Option<String>,
        /// The repository (`owner/name` or `name`). Default: the one of the current directory
        #[arg(long, add = ArgValueCompleter::new(complete::complete_repo))]
        repo: Option<RepoRef>,
        /// Open it in the Develop mode afterwards
        #[arg(long)]
        open: bool,
        /// Start Claude in it with the first message read from this file (`-`: standard input). When a bot
        /// runs this, serpiff tells the bot when the conversation stops
        #[arg(long, value_name = "FILE", value_hint = clap::ValueHint::FilePath)]
        prompt_file: Option<String>,
        /// The model Claude starts with (default: opus). Needs --prompt-file
        #[arg(long, add = ArgValueCompleter::new(complete::complete_model))]
        model: Option<String>,
        /// The permission mode Claude starts with (default: auto). Needs --prompt-file
        #[arg(long, add = ArgValueCompleter::new(complete::complete_mode))]
        mode: Option<String>,
        /// The effort Claude starts with (default: medium). Needs --prompt-file
        #[arg(long, add = ArgValueCompleter::new(complete::complete_effort))]
        effort: Option<String>,
        /// Print the server's response as JSON
        #[arg(long)]
        json: bool,
    },
    /// List the worktrees of the Develop mode
    List {
        /// Only this repository (`owner/name` or `name`)
        #[arg(long, add = ArgValueCompleter::new(complete::complete_repo))]
        repo: Option<RepoRef>,
        /// Print the sessions of the Develop list as JSON
        #[arg(long)]
        json: bool,
    },
    /// Show a worktree in serpiff in the Develop mode
    Open {
        /// The worktree's name, its branch, or its path. Default: the worktree of the current
        /// directory
        #[arg(add = ArgValueCompleter::new(complete::complete_worktree_target))]
        target: Option<String>,
        /// The repository, when the name is in more than one
        #[arg(long, add = ArgValueCompleter::new(complete::complete_repo))]
        repo: Option<RepoRef>,
    },
    /// Start Claude in a worktree of the Develop mode with a first message
    Chat {
        /// The worktree's name, its branch, or its path. Default: the worktree of the current
        /// directory
        #[arg(add = ArgValueCompleter::new(complete::complete_worktree_target))]
        target: Option<String>,
        /// Read the first message from this file (`-`: standard input). When a bot runs this, serpiff tells the
        /// bot when the conversation stops
        #[arg(long, value_name = "FILE", required = true, value_hint = clap::ValueHint::FilePath)]
        prompt_file: String,
        /// The model Claude starts with (default: opus)
        #[arg(long, add = ArgValueCompleter::new(complete::complete_model))]
        model: Option<String>,
        /// The permission mode Claude starts with (default: auto)
        #[arg(long, add = ArgValueCompleter::new(complete::complete_mode))]
        mode: Option<String>,
        /// The effort Claude starts with (default: medium)
        #[arg(long, add = ArgValueCompleter::new(complete::complete_effort))]
        effort: Option<String>,
        /// The repository, when the name is in more than one
        #[arg(long, add = ArgValueCompleter::new(complete::complete_repo))]
        repo: Option<RepoRef>,
        /// Print the serpiff session and the Claude session as JSON
        #[arg(long)]
        json: bool,
    },
    /// Remove a worktree (and its branch, if its commits are pushed)
    Remove {
        /// The worktree's name, its branch, or its path. Default: the worktree of the current
        /// directory
        #[arg(add = ArgValueCompleter::new(complete::complete_worktree_target))]
        target: Option<String>,
        /// The repository, when the name is in more than one
        #[arg(long, add = ArgValueCompleter::new(complete::complete_repo))]
        repo: Option<RepoRef>,
        /// Remove it even if that loses uncommitted changes or commits that are in no branch
        #[arg(long)]
        force: bool,
    },
}

impl From<AddTypeArg> for TargetType {
    fn from(t: AddTypeArg) -> Self {
        match t {
            AddTypeArg::Pr => TargetType::Pr,
            AddTypeArg::Branch => TargetType::Branch,
        }
    }
}

impl From<TargetTypeArg> for TargetType {
    fn from(t: TargetTypeArg) -> Self {
        match t {
            TargetTypeArg::Pr => TargetType::Pr,
            TargetTypeArg::Branch => TargetType::Branch,
            TargetTypeArg::Id => TargetType::Id,
        }
    }
}

/// The limit for the whole of `session status`, connecting included. Below the
/// Claude Code mod's 10 s timeout (docs/design.md §35), so `serp` ends on its
/// own even if the mod's runner does not kill it.
const STATUS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

async fn run(cli: Cli) -> client::Result<()> {
    let process_cwd = std::env::current_dir().map_err(|e| {
        CliError::Failed(t(Message::SerpCwdReadFailed, &[("error", &e.to_string())]))
    })?;
    // `-C` is relative to the process's directory, like `git -C`.
    let cwd = match &cli.dir {
        Some(dir) => process_cwd.join(dir),
        None => process_cwd,
    };
    // Usage errors are reported before connecting (and before starting the app), so they are exit 2 even
    // when serpiff is not running.
    let status_cwd = cwd.clone();
    // The version check (§30 「`serp` とサーバーの版の食い違い」) is separate
    // from connecting: `--open` passes its refusal through `show_open_failure`
    // like any other exit 1, so the app can show it (§32).
    let connect_unchecked = || async {
        client::Result::Ok(Ctx {
            client: Client::connect_or_start().await?,
            cwd: cwd.clone(),
        })
    };
    let connect = || async {
        let ctx = connect_unchecked().await?;
        ctx.client.check_api()?;
        client::Result::Ok(ctx)
    };
    match cli.command {
        Command::Completion { .. } => unreachable!("handled in main"),
        Command::Repo { command } => match command {
            RepoCommand::Add { path } => connect().await?.repo_add(path).await,
            RepoCommand::List { json } => connect().await?.repo_list(json).await,
            RepoCommand::Remove { repo, force } => connect().await?.repo_remove(&repo, force).await,
        },
        Command::Worktree { command } => match command {
            WorktreeCommand::Add {
                target,
                base,
                name,
                repo,
                open,
                prompt_file,
                model,
                mode,
                effort,
                json,
            } => {
                if name.as_deref() == Some("") {
                    usage_error(
                        &["worktree", "add"],
                        ErrorKind::InvalidValue,
                        &Message::SerpWorktreeEmptyName.format(lang::current(), &[]),
                    );
                }
                if is_path_shape(&target) && (base.is_some() || name.is_some()) {
                    usage_error(
                        &["worktree", "add"],
                        ErrorKind::ArgumentConflict,
                        &Message::SerpWorktreePathOptions.format(lang::current(), &[]),
                    );
                }
                let prompt = prompt_options(&["worktree", "add"], prompt_file, model, mode, effort)
                    .map(|p| load_prompt(p, &cwd))
                    .transpose()?;
                let opts = AddOptions {
                    base,
                    name,
                    repo,
                    open,
                    json,
                    prompt,
                };
                if open {
                    // A failure is shown in the app like the other `--open`s (§32).
                    let ctx = connect_unchecked().await?;
                    let result = async {
                        ctx.client.check_api()?;
                        ctx.worktree_add(&target, opts).await
                    }
                    .await;
                    ctx.show_open_failure(&target, result).await
                } else {
                    connect().await?.worktree_add(&target, opts).await
                }
            }
            WorktreeCommand::List { repo, json } => {
                connect().await?.worktree_list(repo.as_ref(), json).await
            }
            WorktreeCommand::Open { target, repo } => {
                let ctx = connect_unchecked().await?;
                let result = async {
                    ctx.client.check_api()?;
                    ctx.worktree_open(target.as_deref(), repo.as_ref()).await
                }
                .await;
                ctx.show_open_failure(target.as_deref().unwrap_or("."), result)
                    .await
            }
            WorktreeCommand::Chat {
                target,
                prompt_file,
                model,
                mode,
                effort,
                repo,
                json,
            } => {
                let prompt = load_prompt(
                    prompt_options(
                        &["worktree", "chat"],
                        Some(prompt_file),
                        model,
                        mode,
                        effort,
                    )
                    .expect("--prompt-file is required"),
                    &cwd,
                )?;
                connect()
                    .await?
                    .worktree_chat(target.as_deref(), repo.as_ref(), &prompt, json)
                    .await
            }
            WorktreeCommand::Remove {
                target,
                repo,
                force,
            } => {
                connect()
                    .await?
                    .worktree_remove(target.as_deref(), repo.as_ref(), force)
                    .await
            }
        },
        Command::Session { command } => match command {
            SessionCommand::Add {
                target,
                ty,
                worktree,
                open,
                json,
            } => {
                let parsed = parse_or_exit(&["session", "add"], &target, ty.map(Into::into), true);
                let worktree = parse_worktree(worktree.as_deref(), lang::current()).unwrap_or_else(
                    |message| usage_error(&["session", "add"], ErrorKind::InvalidValue, &message),
                );
                if open {
                    let ctx = connect_unchecked().await?;
                    let result = async {
                        ctx.client.check_api()?;
                        ctx.session_add(&target, parsed, worktree, open, json).await
                    }
                    .await;
                    ctx.show_open_failure(&target, result).await
                } else {
                    let ctx = connect().await?;
                    ctx.session_add(&target, parsed, worktree, open, json).await
                }
            }
            SessionCommand::List { repo, json } => {
                connect().await?.session_list(repo.as_ref(), json).await
            }
            SessionCommand::Open { target, ty } => {
                let parsed =
                    parse_or_exit(&["session", "open"], &target, ty.map(Into::into), false);
                let ctx = connect_unchecked().await?;
                let result = async {
                    ctx.client.check_api()?;
                    ctx.session_open(&target, parsed).await
                }
                .await;
                ctx.show_open_failure(&target, result).await
            }
            SessionCommand::Refresh { target, ty } => {
                let target =
                    parse_or_exit(&["session", "refresh"], &target, ty.map(Into::into), false);
                connect().await?.session_refresh(target).await
            }
            SessionCommand::Remove { target, ty } => {
                let target =
                    parse_or_exit(&["session", "remove"], &target, ty.map(Into::into), false);
                connect().await?.session_remove(target).await
            }
            SessionCommand::Url {
                target,
                ty,
                review_only,
            } => {
                let target = parse_or_exit(&["session", "url"], &target, ty.map(Into::into), false);
                connect().await?.session_url(target, review_only).await
            }
            SessionCommand::Status { target, ty, json } => {
                let target =
                    parse_or_exit(&["session", "status"], &target, ty.map(Into::into), false);
                // Unlike the others, never starts the app, and gives up after
                // STATUS_TIMEOUT as a whole so a hung serpiff cannot leave it
                // running (docs/design.md §30).
                let status = async {
                    let ctx = Ctx {
                        client: Client::connect_existing().await?,
                        cwd: status_cwd,
                    };
                    ctx.client.check_api()?;
                    ctx.session_status(target, json).await
                };
                match tokio::time::timeout(STATUS_TIMEOUT, status).await {
                    Ok(result) => result,
                    Err(_) => Err(CliError::Failed(t(
                        Message::SerpStatusTimeout,
                        &[("seconds", &STATUS_TIMEOUT.as_secs().to_string())],
                    ))),
                }
            }
        },
    }
}

/// Reports a usage error as clap would, for the subcommand at `path`
/// (its usage line, `error:` prefix, exit code 2).
fn usage_error(path: &[&str], kind: ErrorKind, message: &str) -> ! {
    let mut cmd = Cli::command();
    cmd.build();
    let mut current = &mut cmd;
    for name in path {
        current = current
            .find_subcommand_mut(name)
            .expect("known subcommand path");
    }
    current.error(kind, message).exit()
}

/// `--prompt-file`, `--model`, `--mode` and `--effort` (docs/design.md §65). The last three go
/// with the file, and are checked the way the server does, before anything is created.
fn prompt_options(
    path: &[&str],
    file: Option<String>,
    model: Option<String>,
    mode: Option<String>,
    effort: Option<String>,
) -> Option<PromptOptions> {
    let lang = lang::current();
    let Some(file) = file else {
        if model.is_some() || mode.is_some() || effort.is_some() {
            usage_error(
                path,
                ErrorKind::MissingRequiredArgument,
                &Message::SerpWorktreePromptOptions.format(lang, &[]),
            );
        }
        return None;
    };
    if let Some(model) = &model
        && !serpiff_core::claude_chat::valid_model(model)
    {
        usage_error(
            path,
            ErrorKind::InvalidValue,
            &Message::SerpWorktreeInvalidModel.format(lang, &[("value", model)]),
        );
    }
    if let Some(mode) = &mode
        && !serpiff_core::claude_chat::valid_mode(mode)
    {
        usage_error(
            path,
            ErrorKind::InvalidValue,
            &Message::SerpWorktreeInvalidMode.format(
                lang,
                &[
                    ("value", mode),
                    (
                        "modes",
                        &serpiff_core::claude_chat::PERMISSION_MODES.join(", "),
                    ),
                ],
            ),
        );
    }
    if let Some(effort) = &effort
        && !serpiff_core::claude_chat::valid_effort(effort)
    {
        usage_error(
            path,
            ErrorKind::InvalidValue,
            &Message::SerpWorktreeInvalidEffort.format(
                lang,
                &[
                    ("value", effort),
                    (
                        "efforts",
                        &serpiff_core::claude_chat::EFFORT_LEVELS.join(", "),
                    ),
                ],
            ),
        );
    }
    // A bot's `claude` has its id here; the server then tells the bot when the worker stops (§80).
    let bot_id = match commands::worktree::bot_id_from_os(
        std::env::var_os(commands::worktree::BOT_ID_ENV).as_deref(),
    ) {
        Ok(id) => id,
        Err(value) => {
            eprintln!(
                "{}",
                Message::SerpWorktreeBotIdInvalid.format(
                    lang,
                    &[("name", commands::worktree::BOT_ID_ENV), ("value", &value)]
                )
            );
            None
        }
    };
    Some(PromptOptions {
        file,
        text: String::new(),
        model,
        mode,
        effort,
        bot_id,
    })
}

/// Reads the prompt the options name (before connecting to serpiff).
fn load_prompt(mut prompt: PromptOptions, cwd: &std::path::Path) -> client::Result<PromptOptions> {
    prompt.text = commands::worktree::read_prompt(&prompt.file, cwd)?;
    Ok(prompt)
}

fn parse_or_exit(path: &[&str], target: &str, ty: Option<TargetType>, allow_base: bool) -> Target {
    parse_target(target, ty, allow_base, lang::current())
        .unwrap_or_else(|message| usage_error(path, ErrorKind::InvalidValue, &message))
}

fn main() -> ExitCode {
    // Answers a shell's completion request (`_SERP_COMPLETE` set) and exits.
    // Before the runtime exists: the candidates build their own.
    CompleteEnv::with_factory(Cli::command)
        .var(complete::ENV_VAR)
        .complete();
    let cli = Cli::parse();
    // The script needs neither the server nor the runtime. A failed write
    // (a closed pipe) is not an error.
    if let Command::Completion { shell } = cli.command {
        let _ = complete::write_script(shell, &mut std::io::stdout());
        return ExitCode::SUCCESS;
    }
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            eprintln!(
                "{}",
                t(Message::SerpRuntimeFailed, &[("error", &e.to_string())])
            );
            return ExitCode::FAILURE;
        }
    };
    runtime.block_on(async {
        match run(cli).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("{}", e.message());
                ExitCode::from(e.exit_code())
            }
        }
    })
}
