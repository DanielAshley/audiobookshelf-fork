#!/bin/bash
#
# rebuild.sh
#
# Rebuilds the custom Audiobookshelf Docker image from the current branch
# and restarts the container cleanly.
#
# Usage:
#   ./rebuild.sh
#
# This is especially useful on the custom-metadata-updater branch when
# testing changes to the metadata system.

set -euo pipefail

echo "=========================================="
echo "  Audiobookshelf Custom Rebuild"
echo "  Branch: $(git branch --show-current 2>/dev/null || echo 'unknown')"
echo "  Time:   $(date)"
echo "=========================================="
echo ""

# Make sure we're in the project root
if [ ! -f "Dockerfile" ]; then
  echo "Error: Dockerfile not found. Run this script from the project root." >&2
  exit 1
fi

# A compose project is required for build / up / down
if [ ! -f "docker-compose.yml" ] && [ ! -f "compose.yml" ]; then
  echo "Error: no docker-compose.yml / compose.yml found. Run this from the project root." >&2
  exit 1
fi

# Docker (with the compose plugin) must be available before we tear anything down
if ! command -v docker >/dev/null 2>&1; then
  echo "Error: 'docker' is not installed or not on PATH." >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "Error: the Docker Compose plugin is not available ('docker compose' failed)." >&2
  exit 1
fi

echo ">>> Step 1: Building Docker image (this may take a few minutes)..."
docker compose build --progress=plain

echo ""
echo ">>> Step 2: Stopping existing container (if running)..."
docker compose down

echo ""
echo ">>> Step 3: Starting container with new image..."
docker compose up -d

echo ""
echo ">>> Step 4: Showing recent logs (press Ctrl+C to detach)..."
echo "    (You can always run: docker compose logs -f)"
echo ""
# The rebuild itself is already done; following logs is just convenience, so a
# Ctrl+C detach (non-zero exit) must not make the script report overall failure.
docker compose logs --tail=50 -f || true
