#!/bin/bash
#
# reprocess-maintenance-stop.sh
#
# Purpose: Safely quiesce the book-processor reprocess pipeline BEFORE
#          deploying code changes to audiobookshelf or book-processor, so an
#          in-flight reprocess job can't be interrupted mid-encode/mid-apply
#          by the container rebuild/restart.
#
# What it does (in order):
#   1. Finds the active ReprocessJob (if any) via the ABS admin API.
#   2. Cancels it via POST /api/reprocess-jobs/:id/cancel — this is the SAME
#      endpoint the monitor page's Cancel button uses. It marks the job
#      failed and, if a force-stop had caught an in-place apply mid-way
#      (original folder set aside at <path>.abs-reprocess-old but not yet
#      committed/discarded), restores the original folder from that backup.
#      The ORIGINAL library item/folder is never at risk here: ABS's design
#      never deletes/replaces it until a corrected result is fully validated,
#      so at every other job stage there is nothing to restore.
#   3. Force-stops the abs-book-processor container (docker compose stop) —
#      this SIGTERMs/SIGKILLs any in-flight m4b-tool/ffmpeg/whisper subprocess
#      immediately rather than waiting for it to finish.
#   4. Quarantines (never deletes) book-processor's own working directories
#      (new/, convert/, processed/) into stale/maintenance-stop-<timestamp>/
#      so the pipeline's next start has a clean slate — no half-encoded file
#      or partial staged copy left lying around to confuse the next run.
#
# After this script finishes, it is safe to `docker compose down && docker
# compose up -d` (or build new images) — the reprocess job (if there was one)
# is cleanly failed, the original library files are untouched, and
# book-processor starts with an empty working set. Re-run the reprocess
# (manually, or let the next autoFixMultiFileBooks sweep pick it back up)
# after redeploying.
#
# Usage:
#   ./scripts/reprocess-maintenance-stop.sh              # interactive
#   ./scripts/reprocess-maintenance-stop.sh --yes        # non-interactive
#   ./scripts/reprocess-maintenance-stop.sh --dry-run    # show what would happen

set -euo pipefail

DRY_RUN=false
YES=false
ABS_URL="http://localhost:13378"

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
            sed -n '2,32p' "$0" | sed 's/^# \?//'
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            echo "Use --help for usage." >&2
            exit 1
            ;;
    esac
done

if ! command -v git >/dev/null 2>&1; then
    echo "ERROR: 'git' is not installed or not on PATH." >&2
    exit 1
fi
if ! REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)"; then
    echo "ERROR: not inside a git repository." >&2
    exit 1
fi
cd "$REPO_ROOT"

for tool in sqlite3 curl python3 docker; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "ERROR: '$tool' is required but not found on PATH." >&2
        exit 1
    fi
done

DB_PATH="$REPO_ROOT/config/absdatabase.sqlite"
HANDOFF_DIR="$REPO_ROOT/book-processor-handoff"

if [[ ! -f "$DB_PATH" ]]; then
    echo "ERROR: ABS database not found at $DB_PATH" >&2
    exit 1
fi

echo "==> Looking for an active reprocess job..."
ACTIVE_JOB_JSON=$(sqlite3 -json "$DB_PATH" "SELECT id, status, json_extract(result,'\$.title') AS title FROM reprocessJobs WHERE status IN ('queued','staging','processing','review','fix','completing') ORDER BY createdAt DESC LIMIT 1;")

if [[ -z "$ACTIVE_JOB_JSON" || "$ACTIVE_JOB_JSON" == "[]" ]]; then
    echo "   No active reprocess job — nothing to cancel."
    JOB_ID=""
else
    JOB_ID=$(python3 -c "import json,sys; print(json.loads(sys.argv[1])[0]['id'])" "$ACTIVE_JOB_JSON")
    JOB_STATUS=$(python3 -c "import json,sys; print(json.loads(sys.argv[1])[0]['status'])" "$ACTIVE_JOB_JSON")
    JOB_TITLE=$(python3 -c "import json,sys; print(json.loads(sys.argv[1])[0].get('title') or '(untitled)')" "$ACTIVE_JOB_JSON")
    echo "   Active job: $JOB_ID — \"$JOB_TITLE\" (status: $JOB_STATUS)"
fi

echo ""
echo "This will:"
[[ -n "$JOB_ID" ]] && echo "  • Cancel reprocess job $JOB_ID via the ABS API (restoring an in-place backup if one is mid-apply)"
echo "  • Force-stop the abs-book-processor container (docker compose stop)"
echo "  • Quarantine book-processor's new/, convert/ and processed/ working dirs to stale/"
echo ""

if [[ "$DRY_RUN" == true ]]; then
    echo "==> DRY RUN — no changes will be made"
    exit 0
fi

if [[ "$YES" != true ]]; then
    read -rp "Proceed? [y/N] " ans
    if [[ ! "$ans" =~ ^[Yy]$ ]]; then
        echo "Aborted."
        exit 1
    fi
fi

if [[ -n "$JOB_ID" ]]; then
    echo "==> Cancelling job $JOB_ID..."
    ROOT_TOKEN=$(sqlite3 "$DB_PATH" "SELECT token FROM users WHERE type='root' LIMIT 1;")
    if [[ -z "$ROOT_TOKEN" ]]; then
        echo "ERROR: could not find a root user token in the ABS database." >&2
        exit 1
    fi
    HTTP_CODE=$(curl -s -o /tmp/reprocess-cancel-response.json -w '%{http_code}' \
        -X POST -H "Authorization: Bearer $ROOT_TOKEN" \
        "$ABS_URL/api/reprocess-jobs/$JOB_ID/cancel")
    if [[ "$HTTP_CODE" != "200" ]]; then
        echo "ERROR: cancel request failed (HTTP $HTTP_CODE). Is audiobookshelf running at $ABS_URL?" >&2
        cat /tmp/reprocess-cancel-response.json >&2 2>/dev/null || true
        exit 1
    fi
    echo "   Job $JOB_ID cancelled."
fi

echo "==> Force-stopping abs-book-processor..."
docker compose stop abs-book-processor

echo "==> Quarantining book-processor working directories..."
STAMP=$(date +%s)
QUARANTINE_DIR="$HANDOFF_DIR/stale/maintenance-stop-$STAMP"
mkdir -p "$QUARANTINE_DIR"
MOVED_ANY=false
for subdir in new convert processed; do
    src="$HANDOFF_DIR/$subdir"
    if [[ -d "$src" ]] && [[ -n "$(ls -A "$src" 2>/dev/null)" ]]; then
        mkdir -p "$QUARANTINE_DIR/$subdir"
        mv "$src"/* "$QUARANTINE_DIR/$subdir"/ 2>/dev/null || true
        MOVED_ANY=true
    fi
done
if [[ "$MOVED_ANY" == true ]]; then
    echo "   Working dirs quarantined to: $QUARANTINE_DIR"
else
    echo "   Working dirs were already empty — nothing to quarantine."
    rmdir "$QUARANTINE_DIR" 2>/dev/null || true
fi

echo ""
echo "✅ Done. The reprocess pipeline is quiesced — no active job, no in-flight"
echo "   subprocess, and book-processor's working directories are clean."
echo "   It is now safe to redeploy (docker compose down/up, image rebuilds, etc.)."
echo ""
echo "After redeploying, re-run the reprocess manually or let the next"
echo "autoFixMultiFileBooks sweep pick it back up — the original library item"
echo "was never touched."
echo ""
