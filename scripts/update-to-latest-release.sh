#!/bin/bash
#
# update-to-latest-release.sh
#
# Purpose: Integrate the latest upstream *stable release tag* (from advplyr)
#          INTO this fork's main branch, PRESERVING the fork's custom commits.
#
# IMPORTANT — main is the fork's mainline, NOT an upstream mirror.
#   main carries the custom-metadata-updater / book-processor reprocess work
#   (dozens of commits). This script therefore MERGES the upstream release into
#   main; it does NOT hard-reset main to the tag (that would wipe the fork).
#   An earlier version of this script did reset+force-push — that is why main
#   must never be reset to a bare upstream tag again.
#
# Usage:
#   ./scripts/update-to-latest-release.sh           # interactive with confirmation
#   ./scripts/update-to-latest-release.sh --yes     # non-interactive (CI / automation)
#   ./scripts/update-to-latest-release.sh --dry-run # show what would happen
#
# Requirements:
#   - 'upstream' remote must point to the original creator (advplyr/audiobookshelf) on GitHub
#   - 'origin' remote must point to your GitLab fork (git@gitlab.com:DanielAshley/audiobookshelf.git)
#   - SSH key configured for GitLab (as per AGENTS.md)
#
# Remotes convention:
#   origin   = your GitLab repo (primary; auto-mirrors to your GitHub fork)
#   github   = your GitHub fork (DanielAshley/audiobookshelf)
#   upstream = original creator on GitHub (advplyr/audiobookshelf)
#
# Note: This script manages the 'main' branch only.
#
# What it does:
#   1. Fetches all tags from upstream
#   2. Finds the highest semantic version tag (vX.Y.Z)
#   3. Stashes any local changes (including untracked)
#   4. MERGES that tag into main (a merge commit — fork commits are preserved)
#   5. On a clean merge, pushes main to origin (a normal push — no force)
#   6. Restores your stashed changes
#
# Safety:
#   - Never resets/force-pushes main — the fork's commits are never discarded
#   - A merge CONFLICT aborts cleanly (git merge --abort) and asks you to
#     resolve it by hand; nothing is pushed in that case
#   - Always stashes first

set -euo pipefail

DRY_RUN=false
YES=false

# Fail fast (with a clear message) rather than masking a non-repo dir as "."
if ! command -v git >/dev/null 2>&1; then
    echo "ERROR: 'git' is not installed or not on PATH." >&2
    exit 1
fi
if ! REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)"; then
    echo "ERROR: not inside a git repository." >&2
    exit 1
fi

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run|-n)
            DRY_RUN=true
            shift
            ;;
        --yes|-y)
            YES=true
            shift
            ;;
        --help|-h)
            sed -n '2,30p' "$0" | sed 's/^# \?//'
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            echo "Use --help for usage." >&2
            exit 1
            ;;
    esac
done

cd "$REPO_ROOT"

# --- Safety checks ---
if ! git remote get-url upstream >/dev/null 2>&1; then
    echo "ERROR: 'upstream' remote is not configured."
    echo "Run this first:"
    echo "  git remote add upstream git@github.com:advplyr/audiobookshelf.git"
    exit 1
fi

if ! git remote get-url origin >/dev/null 2>&1; then
    echo "ERROR: 'origin' remote is not configured."
    exit 1
fi

CURRENT_BRANCH=$(git branch --show-current)
TARGET_BRANCH="main"

if [[ "$CURRENT_BRANCH" != "$TARGET_BRANCH" && "$CURRENT_BRANCH" != "master" ]]; then
    echo "WARNING: You are on branch '$CURRENT_BRANCH', not $TARGET_BRANCH."
    if [[ "$YES" != true ]]; then
        read -rp "Continue anyway? [y/N] " ans
        [[ "$ans" =~ ^[Yy]$ ]] || exit 1
    fi
fi

echo "==> Fetching latest tags from original creator (upstream)..."
if [[ "$DRY_RUN" == true ]]; then
    echo "   (dry-run: would run 'git fetch upstream --tags --prune')"
else
    git fetch upstream --tags --prune --quiet
fi

# Find the latest stable release tag (vX.Y.Z, sorted by version)
LATEST_TAG=$(git tag --list 'v[0-9]*' --sort=-v:refname | head -1)

if [[ -z "$LATEST_TAG" ]]; then
    echo "ERROR: No version tags found from upstream."
    exit 1
fi

CURRENT_DESCRIBE=$(git describe --tags --always 2>/dev/null || echo "unknown")

echo ""
echo "Current state:           $CURRENT_DESCRIBE"
echo "Latest stable release:   $LATEST_TAG"
echo ""

if git merge-base --is-ancestor "$LATEST_TAG" HEAD 2>/dev/null; then
    echo "✓ Your branch is already at or beyond the latest release tag."
    echo "  Nothing to do."
    exit 0
fi

echo "This will:"
echo "  • Stash any uncommitted work (including untracked files)"
echo "  • MERGE $LATEST_TAG into '$TARGET_BRANCH' (fork commits preserved)"
echo "  • Push '$TARGET_BRANCH' to your fork (origin/$TARGET_BRANCH) — normal push, no force"
echo "  • Restore your stashed work"
echo ""

if [[ "$DRY_RUN" == true ]]; then
    echo "==> DRY RUN - no changes will be made"
    echo "Would merge tag:  $LATEST_TAG  into  $TARGET_BRANCH"
    echo "Would push to:    $(git remote get-url origin)"
    exit 0
fi

if [[ "$YES" != true ]]; then
    read -rp "Proceed with merging $LATEST_TAG into $TARGET_BRANCH? [y/N] " ans
    if [[ ! "$ans" =~ ^[Yy]$ ]]; then
        echo "Aborted."
        exit 1
    fi
fi

echo "==> Stashing local changes..."
STASH_NAME="update-to-release-$(date +%s)"
if git stash push -u -m "$STASH_NAME" --quiet; then
    STASHED=true
else
    STASHED=false
fi

restore_stash() {
    if [[ "$STASHED" == true ]]; then
        echo "==> Restoring your stashed changes..."
        git stash pop --quiet || echo "Note: Stash pop had conflicts. Your changes are safe in the stash (git stash list)."
    fi
}

echo "==> Checking out $TARGET_BRANCH and merging $LATEST_TAG..."
git checkout -q "$TARGET_BRANCH"

if ! git merge --no-ff "$LATEST_TAG" -m "Merge upstream release $LATEST_TAG into fork $TARGET_BRANCH"; then
    echo ""
    echo "✗ The merge hit conflicts and was left in progress."
    echo "  Resolve them, then:  git add -A && git commit"
    echo "  Or bail out cleanly: git merge --abort"
    echo ""
    echo "  (Aborting the merge now so the repo is left clean; nothing was pushed.)"
    git merge --abort || true
    restore_stash
    echo ""
    echo "Nothing was pushed. Re-run after resolving, or merge $LATEST_TAG by hand."
    exit 1
fi

echo "==> Pushing $TARGET_BRANCH to your fork (origin) via SSH..."
git push origin "$TARGET_BRANCH"

restore_stash

echo ""
echo "✅ Done. Merged upstream release $LATEST_TAG into your fork's $TARGET_BRANCH."
echo "   Your custom commits are preserved; origin/$TARGET_BRANCH updated (mirrors to GitHub)."
echo ""
echo "To do this again in the future, just run:"
echo "  ./scripts/update-to-latest-release.sh"
echo ""
