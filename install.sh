#!/bin/sh
# Installs or updates the setup on this machine. Idempotent; nothing is deleted
# (anything in the way goes to ~/.agent-setup/backups/<timestamp>).
#   ./install.sh            install
#   ./install.sh --dry-run  show what would change
set -eu
ROOT="$(cd "$(dirname "$0")" && pwd)"
case "${1:-}" in
  "") DRY="" ;;
  --dry-run) DRY="--dry-run" ;;
  *) echo "uso: ./install.sh [--dry-run]" >&2; exit 2 ;;
esac

if [ -n "$DRY" ]; then
  brew bundle check --file "$ROOT/Brewfile" --verbose || true
else
  brew bundle --no-upgrade --file "$ROOT/Brewfile"
fi
# The CLI's own dependency, inside this folder; the dry-run needs it to compute the plan.
(cd "$ROOT" && npm ci --omit=dev --no-audit --no-fund)
exec node "$ROOT/bin/ag" setup $DRY
