# Changelog

User-facing changes to the serpiff Claude Code mod, listed by version. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

English | [日本語](CHANGELOG-ja.md)

## [0.1.1] - 2026-12-20

### Changed

- The install command is now `/plugin install serpiff --marketplace serpiff/claude-plugin`. The marketplace now lives in serpiff/claude-plugin, so the mod can be installed and updated without waiting for a serpiff release

## [0.1.0] - 2026-12-20

### Added

- `/serpiff [<target>]` opens the serpiff Review (the Review-only page) of a worktree (or a PR, a branch) in a browser. In a Claude Desktop Code session it opens the browser pane (checked to work there with Claude Code 2.1.353) and brings the pane up beside the chat; if the pane cannot be shown, the output adds how to show it (`Cmd+Shift+B`, or `Ctrl+Shift+B` on Windows). Otherwise, or if the pane cannot be used, it opens the OS's default browser
- In a Develop worktree with no argument, `/serpiff` opens the Review of the branch's open pull request. When there is none it opens nothing and says so
- The prompt footer shows how far the review of the session's worktree has come (for example `PR #42 · 12/30 (76/88) viewed`), colored by state. It is also refreshed right after `/serpiff`
- The mod's own texts (the footer and the `/serpiff` description and result) follow serpiff's display language, English or Japanese. When the language cannot be read, the OS language is used
- Requires Claude Code 2.1.346 or later. `/serpiff` also requires serp 0.5.6 or later; an older `serp` makes it say so

