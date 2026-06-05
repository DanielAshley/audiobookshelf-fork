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

set -e

echo "=========================================="
echo "  Audiobookshelf Custom Rebuild"
echo "  Branch: $(git branch --show-current)"
echo "  Time:   $(date)"
echo "=========================================="
echo ""

# Make sure we're in the project root
if [ ! -f "Dockerfile" ]; then
  echo "Error: Dockerfile not found. Run this script from the project root."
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
docker compose logs --tail=50 -f
