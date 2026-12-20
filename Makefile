# Development entry points. `make` alone prints this list.
#
# Each `##` comment after a target is its line in `make help`. Recipes call
# the same commands `.claude/docs/checks.md` and docs/development.md document, so the
# two never drift: this file is the shortcut, not a second definition.

.DEFAULT_GOAL := help

.PHONY: help srv web-dev storybook app-dev app-dev-config app-build check web-deps site i18n-table chrome-icons dev-icon orca-media

help: ## Show this list
	@grep -E '^[a-zA-Z0-9_-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "} {printf "  %-14s %s\n", $$1, $$2}'

# The three long-running targets end with Ctrl+C. Without the trap, the
# recipe's shell dies of SIGINT along with its child, and make reports that
# as an error (Git Bash: `Error 512` = SIGINT << 8 in the MSYS convention,
# which is why a trailing `|| true` never ran). With the trap the shell
# survives, waits for the child, and exits 0. A real failure of the child
# (a missing binary, a bad config) still exits non-zero.
INTERRUPT_OK = trap 'exit 0' INT TERM;
srv: ## Start the API server (serpiffd) on :3939 (`cargo run -- serve`)
	@$(INTERRUPT_OK) cargo run -- serve

web-dev: web-deps ## Start the Vite dev server on :5173 (proxies /api to :3939)
	@$(INTERRUPT_OK) cd web && npm run dev

storybook: web-deps ## Start Storybook on :6006 (docs/design.md §26)
	@$(INTERRUPT_OK) cd web && npm run storybook

app-dev: web-deps ## Run the Tauri app in debug mode (rebuilds web/dist first); runs next to the installed app (own identifier, data in ~/.local/share/serpiff-dev)
	@$(INTERRUPT_OK) cd web && npm run app:dev

app-dev-config: ## Copy the installed app's config.toml into the dev app's data (make app-dev)
	@src="$${XDG_CONFIG_HOME:-$$HOME/.config}/serpiff/config.toml"; \
	dst="$${SERPIFF_HOME:-$$HOME/.local/share/serpiff-dev}/config/config.toml"; \
	if [ ! -f "$$src" ]; then echo "not found: $$src" >&2; exit 1; fi; \
	if [ -e "$$dst" ]; then echo "already exists: $$dst (remove it and run again)" >&2; exit 1; fi; \
	mkdir -p "$$(dirname "$$dst")" && cp "$$src" "$$dst" && echo "copied $$src -> $$dst"

app-build: web-deps ## Build the release app and installer (target/release/bundle/macos, bundle/dmg; Windows: bundle/nsis)
	cd web && npm run app:build

check: web-deps ## Run every check the PR needs (fmt, clippy, tests, typecheck, vitest, lint, Storybook build)
	cargo fmt --check
	cargo clippy --workspace --all-targets -- -D warnings
	cargo test --workspace
	cargo build -p serpiff-app
	cd web && npm run typecheck && npm test && npm run lint && npm run build-storybook
	cd integrations/chrome && node --test

site: web-deps ## Build the public site into target/site (serpiff.com, docs/design.md §17)
	cd web && node scripts/build-site.mjs
	@echo "View it: python3 -m http.server -d target/site 8000  (then open http://localhost:8000/; legal pages end in .html locally)"

i18n-table: ## Print the web and Rust dictionaries as one Markdown table (`PREFIX=menu.` to narrow; docs/design.md §44)
	@node web/scripts/i18n-table.mjs "$(if $(filter command line,$(origin PREFIX)),$(PREFIX))"

dev-icon: ## Redraw the dev app's Dock icon (crates/app/icons/dev/icon.icns) from icon.icon (macOS, Xcode)
	node docs/logo/generator/dev-icon.mjs

orca-media: ## Redraw the Orca plugin page's icon, cover and screenshots (integrations/orca/media/) from docs/images and the logo (macOS, Chrome; docs/logo/README.md)
	node docs/logo/generator/orca-media.mjs

# Chrome extension helpers (.claude/docs/release.md "Chrome 拡張の版", docs/design.md §37; the icons:
# docs/logo/README.md).
chrome-icons: ## Redraw the extension's 128/48 px icons from the installed app's Liquid Glass icon (`SERPIFF_APP=` default: /Applications/serpiff.app)
	node docs/logo/generator/chrome-icons.mjs

# `npm ci` only when web/node_modules is missing or older than the lockfile
# (npm writes node_modules/.package-lock.json on every install, so it is
# the stamp). A fresh worktree therefore needs no manual install step.
web-deps: web/node_modules/.package-lock.json

web/node_modules/.package-lock.json: web/package-lock.json
	cd web && npm ci
