# Changelog

User-facing changes to the serpiff Orca plugin, listed by version. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

English | [日本語](CHANGELOG-ja.md)

## [0.1.1] - 2026-12-19

### Changed

- The plugin's page on orca.dev now shows an icon, a cover image and six screenshots
- The README's install steps are rewritten. Orca does not come with the community catalog, so they add it once and then install from the Orca app (Settings, Plugins) or a terminal. They also cover installing straight from the repository without the catalog, and how each way is updated

## [0.1.0] - 2026-12-19

### Added

- First release. From the command palette (`serpiff: Review this workspace`) or the `serpiff` item in the status bar, it opens the workspace you are viewing in Orca as a serpiff Review in an Orca browser tab. Run it again to close the tab (it switches to the tab instead when the page has unsent input or an open dialog, and in some other cases)
- A setting chooses where the tab opens: split to the right of the terminal (the default) or as a full-width tab
- Failures and notices (for example, no open pull request in a Develop worktree) are shown in a dialog
- Requires serpiff 0.5.6 or later and a Mac with Apple Silicon (macOS only)
