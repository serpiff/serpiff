#!/usr/bin/env bash
# Writes out the part of this repository that is published to the public
# serpiff/serpiff repository, and optionally opens a release pull request there
# (docs/design.md §17 "ソースの公開と public でのビルド").
#
# What it does, in every mode:
#   1. resolves --ref to a commit and reads the version from Cargo.toml at it;
#   2. `git archive`s the commit minus the paths in public/exclude.txt into --out;
#   3. checks the site output (--site-repo, made by web/scripts/build-site.mjs):
#      exactly the six known files, nothing else, no blank marker;
#   4. overlays the site output (README*, CHANGELOG*, issue forms), the public
#      workflows (public/.github/workflows/) and .claude-plugin/marketplace.json;
#   5. prints a summary.
# With --push <branch> it then clones serpiff/serpiff main, replaces its tree with
# the export, commits, force-pushes <branch> and opens a pull request. Without
# --push it is a dry run: it prints the difference against the clone and stops
# (no token is used).
#
# Local use (a dry run). workflow_dispatch can only be used once the workflow
# is on the default branch; before the merge it is not, so run this script by
# hand. From the repository root:
#   (cd web && node scripts/build-site.mjs)    # makes target/site-repo
#   scripts/export-public.sh --site-repo target/site-repo --out /tmp/export
#
# Options:
#   --ref <rev>            commit to export (default HEAD)
#   --site-repo <dir>      target/site-repo from build-site.mjs (required)
#   --out <dir>           empty or missing directory for the exported tree (required)
#   --push <branch>        really publish: push <branch> to the public repository
#                          and open a PR (needs GH_TOKEN). Only release/v<version>
#                          (the version of --ref) and verify/* are accepted.
#   --title <title>        PR title and commit subject (default "Release v<version>")
#   --public-repo <o/n>    default serpiff/serpiff
#
# The token (GH_TOKEN) is handed to the one `git push` through GIT_CONFIG_*
# (http.extraheader), never in a URL or an argument, and nothing here uses `set -x`.
# Only this script is run from the checked-out source, so the caller must run it
# from a commit that is already on main (publish-source.yml checks that).

set -euo pipefail

# macOS tar: do not write AppleDouble (._*) entries.
export COPYFILE_DISABLE=1

ref=HEAD
site_repo=
out=
push_branch=
title=
public_repo=serpiff/serpiff

die() { echo "error: $*" >&2; [ "${GITHUB_ACTIONS:-}" = true ] && echo "::error::$*"; exit 1; }
need_arg() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --ref) need_arg "$@"; ref=$2; shift 2 ;;
    --site-repo) need_arg "$@"; site_repo=$2; shift 2 ;;
    --out) need_arg "$@"; out=$2; shift 2 ;;
    --push) need_arg "$@"; push_branch=$2; shift 2 ;;
    --title) need_arg "$@"; title=$2; shift 2 ;;
    --public-repo) need_arg "$@"; public_repo=$2; shift 2 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ -n "$site_repo" ] || die "--site-repo is required"
[ -n "$out" ] || die "--out is required"
[ -d "$site_repo" ] || die "--site-repo $site_repo is not a directory"
if [ -n "$push_branch" ]; then
  # Becomes a ref name and a refspec: keep it plain.
  [[ $push_branch =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] || die "--push branch '$push_branch' has unusable characters"
  [[ $public_repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "--public-repo '$public_repo' is not owner/name"
fi
if [ -e "$out" ]; then
  [ -d "$out" ] || die "--out $out is not a directory"
  [ -z "$(ls -A "$out")" ] || die "--out $out is not empty"
fi
mkdir -p "$out"
out=$(cd "$out" && pwd)
site_repo=$(cd "$site_repo" && pwd)
# Paths are absolute now; work from the repository root whatever the cwd was.
cd "$(git rev-parse --show-toplevel)"

# --- 1. commit and version ---------------------------------------------------
sha=$(git rev-parse --verify "$ref^{commit}") || die "cannot resolve $ref"
version=$(git show "$sha:Cargo.toml" | awk '
  /^\[/ { in_pkg = ($0 == "[workspace.package]") }
  in_pkg && /^version[[:space:]]*=/ { gsub(/^[^"]*"|".*$/, ""); print; exit }')
version_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
[[ $version =~ $version_re ]] || die "version '$version' in Cargo.toml at ${sha:0:8} is not of the form X.Y.Z"
[ -n "$title" ] || title="Release v$version"
if [ -n "$push_branch" ]; then
  case "$push_branch" in
    release/v*) [ "$push_branch" = "release/v$version" ] \
      || die "--push $push_branch does not match the version $version (expected release/v$version)" ;;
    verify/*) ;;
    *) die "--push accepts only release/v$version and verify/*, not '$push_branch'" ;;
  esac
fi
# export-subst / export-ignore would make `git archive` differ from the tree.
while IFS= read -r f; do
  attrs=$(git show "$sha:$f")
  if grep -Eq 'export-(subst|ignore)' <<< "$attrs"; then
    die "$f uses export-subst or export-ignore; the export would not match the tree"
  fi
done < <(git ls-tree -r --name-only "$sha" | { grep -E '(^|/)\.gitattributes$' || true; })
echo "Exporting ${sha:0:8} (version $version) to $out"

# --- 2. archive minus the exclude list ---------------------------------------
excludes=()
exclude_paths=()
while IFS= read -r line || [ -n "$line" ]; do
  line=${line%%#*}
  line=$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  [ -n "$line" ] || continue
  line=${line%/}
  case "$line" in
    /*|*..*|*:*|*'*'*|*'?'*|*'['*) die "public/exclude.txt: unusable path '$line'" ;;
  esac
  git cat-file -e "$sha:$line" 2> /dev/null \
    || die "public/exclude.txt lists '$line', which does not exist at ${sha:0:8} (renamed or removed?). Fix public/exclude.txt"
  excludes+=(":(exclude,top,literal)$line")
  exclude_paths+=("$line")
done < <(git show "$sha:public/exclude.txt")
[ "${#exclude_paths[@]}" -gt 0 ] || die "public/exclude.txt at ${sha:0:8} lists nothing"

git archive "$sha" -- . "${excludes[@]}" | tar -x -C "$out"
for p in "${exclude_paths[@]}"; do
  if [ -e "$out/$p" ] || [ -L "$out/$p" ]; then
    die "'$p' is excluded but is in the export"
  fi
done

# --- 3. check the site output ------------------------------------------------
# It comes from a runner that ran npm, so nothing in it is trusted.
expected=$(printf '%s\n' CHANGELOG-ja.md CHANGELOG.md ISSUE_TEMPLATE ISSUE_TEMPLATE/bug_report.yml \
  ISSUE_TEMPLATE/feature_request.yml README-ja.md README.md | LC_ALL=C sort)
actual=$(cd "$site_repo" && find . -mindepth 1 | sed 's#^\./##' | LC_ALL=C sort)
if [ "$actual" != "$expected" ]; then
  echo "expected in --site-repo:" >&2; printf '%s\n' "$expected" >&2
  echo "found:" >&2; printf '%s\n' "$actual" >&2
  die "--site-repo does not hold exactly the expected files"
fi
odd=$(find "$site_repo" -mindepth 1 ! -type f ! -type d)
[ -z "$odd" ] || die "--site-repo has entries that are not plain files or directories (symbolic links?): $odd"
[ "$(find "$site_repo" -mindepth 1 -type d | wc -l | tr -d ' ')" = 1 ] && [ -d "$site_repo/ISSUE_TEMPLATE" ] \
  || die "--site-repo has a directory other than ISSUE_TEMPLATE"
hits=$(LC_ALL=C grep -rIn -F '〔' "$site_repo" || true)
if [ -n "$hits" ]; then
  printf '%s\n' "$hits" | head -n 10 | cut -c1-200 >&2
  die "the site output has a blank marker (〔); fill it in the sources first"
fi

# --- 4. overlay ----------------------------------------------------------------
# put <source file> <path under $out>: never writes through a symbolic link.
put() {
  local src=$1 dest="$out/$2" dir
  dir=$(dirname "$dest")
  local d=$dir
  while [ "$d" != "$out" ] && [ "$d" != / ]; do
    [ ! -L "$d" ] || rm -- "$d"
    d=$(dirname "$d")
  done
  mkdir -p "$dir"
  rm -f -- "$dest"
  cp -P "$src" "$dest"
}
for f in README.md README-ja.md CHANGELOG.md CHANGELOG-ja.md; do put "$site_repo/$f" "$f"; done
put "$site_repo/ISSUE_TEMPLATE/bug_report.yml" .github/ISSUE_TEMPLATE/bug_report.yml
put "$site_repo/ISSUE_TEMPLATE/feature_request.yml" .github/ISSUE_TEMPLATE/feature_request.yml

scratch=$(mktemp -d "${TMPDIR:-/tmp}/export-public.XXXXXX")
# git objects are read-only, so make everything writable before removing.
trap 'chmod -R u+w "$scratch"; rm -r -- "$scratch"' EXIT

if git cat-file -e "$sha:public/.github/workflows" 2> /dev/null; then
  mkdir "$scratch/wf"
  git archive "$sha" public/.github/workflows | tar -x -C "$scratch/wf"
  odd=$(find "$scratch/wf" -mindepth 1 ! -type f ! -type d)
  [ -z "$odd" ] || die "public/.github/workflows has entries that are not plain files"
  while IFS= read -r f; do
    put "$scratch/wf/public/.github/workflows/$f" ".github/workflows/$f"
  done < <(cd "$scratch/wf/public/.github/workflows" && find . -type f | sed 's#^\./##' | LC_ALL=C sort)
fi

git show "$sha:integrations/marketplace.json" > "$scratch/marketplace.json"
put "$scratch/marketplace.json" .claude-plugin/marketplace.json

# Nothing private by name anywhere, and no editor / OS litter.
bad=$(find "$out" \( -name CLAUDE.md -o -name CLAUDE.local.md -o -name .claude -o -name .DS_Store -o -name '._*' \))
[ -z "$bad" ] || die "the export holds names that must not be published: $(printf '%s' "$bad" | tr '\n' ' ')"

# --- 5. summary ----------------------------------------------------------------
files=$(find "$out" -type f | wc -l | tr -d ' ')
kb=$(du -sk "$out" | awk '{print $1}')
echo "Exported $files files, $((kb / 1024)) MB (${kb} KB) to $out"

# --- 6-10. compare with serpiff/serpiff main, and publish ----------------------
clone="$scratch/clone"
git clone --quiet --depth 1 --branch main "https://github.com/$public_repo.git" "$clone"

# Do not roll main back: the version already on main must be an ancestor of this one.
last_src=$(git -C "$clone" log -1 --format=%B | tr -d '\r' | sed -n '/^Source: noi\/serpiff@[0-9a-f]\{40\}$/{s/^Source: noi\/serpiff@//;p;q;}')
if [ -n "$last_src" ]; then
  git cat-file -e "$last_src^{commit}" 2> /dev/null \
    || die "$public_repo main was made from noi/serpiff@$last_src, which this checkout does not have (fetch full history)"
  git merge-base --is-ancestor "$last_src" "$sha" \
    || die "$public_repo main was made from noi/serpiff@$last_src, which is not an ancestor of ${sha:0:8}; refusing to roll main back"
else
  echo "Note: the latest commit of $public_repo main has no 'Source: noi/serpiff@<sha>' line (the old form); not checking the order."
fi

find "$clone" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -r -- {} +
tar -C "$out" -cf - . | tar -C "$clone" -xf -
# --force: a .gitignore in the tree must not silently drop tracked files.
git -C "$clone" add -A --force

if git -C "$clone" diff --cached --quiet; then
  echo "No difference from $public_repo main."
  [ -z "$push_branch" ] || die "nothing to publish: the export equals $public_repo main"
  exit 0
fi

if [ -z "$push_branch" ]; then
  echo "Dry run: nothing is pushed. Difference from $public_repo main:"
  git -C "$clone" diff --cached --stat | tail -n 5
  echo "--- added (A), deleted (D), modified (M), renamed (R):"
  git -C "$clone" diff --cached --name-status --no-renames | LC_ALL=C sort -k2 | awk '
    { c[$1]++; if (shown[$1]++ < 40) print }
    END { printf "total: A=%d D=%d M=%d (at most 40 of each are listed)\n", c["A"], c["D"], c["M"] }'
  exit 0
fi

# Publish. The token is only for this part.
[ -n "${GH_TOKEN:-}" ] || die "GH_TOKEN is empty or missing"
auth=$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')
if [ "${GITHUB_ACTIONS:-}" = true ]; then echo "::add-mask::$auth"; fi

# (Only PRs from this repository count; a fork's branch name cannot block us.)
# One release PR at a time (a skipped version would confuse checking the draft),
# and a PR already open on the branch we are about to force-push is not ours to replace.
open_heads=$(gh pr list --repo "$public_repo" --state open --limit 200 --json headRefName,isCrossRepository \
  --jq '.[] | select(.isCrossRepository | not) | .headRefName')
while IFS= read -r head; do
  [ -n "$head" ] || continue
  case "$head" in
    release/v*) die "pull request from '$head' is still open on $public_repo; merge or close it, then run again" ;;
  esac
  [ "$head" != "$push_branch" ] || die "a pull request from '$push_branch' is already open on $public_repo; merge or close it, then run again"
done <<< "$open_heads"

git -C "$clone" \
  -c core.hooksPath=/dev/null -c commit.gpgSign=false \
  -c user.name='github-actions[bot]' \
  -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit --quiet -m "$title" -m "Source: noi/serpiff@$sha"

# Force: release/v* has no other writer, and a run that failed after the push
# must be repeatable.
GIT_CONFIG_COUNT=1 \
GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
GIT_CONFIG_VALUE_0="Authorization: Basic $auth" \
  git -C "$clone" -c core.hooksPath=/dev/null push --quiet --force origin "HEAD:refs/heads/$push_branch"

body="$scratch/pr-body.md"
cat > "$body" <<BODY
Source: noi/serpiff@$sha

This pull request carries the source of v$version exported from the private development repository (scripts/export-public.sh).

- Merge with **squash**: the title and the description of this pull request become the commit on main.
- Merging pushes to main, which runs the release workflow. It builds a release when the version in the source is greater than every existing \`v*\` tag and that version has no tag yet.
BODY
url=$(gh pr create --repo "$public_repo" --base main --head "$push_branch" --title "$title" --body-file "$body")
echo "Pull request: $url"
