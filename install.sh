#!/bin/sh
# Installs or updates the setup on this machine. Idempotent; nothing is deleted
# (anything in the way goes to ~/.agent-setup/backups/<timestamp>).
#   ./install.sh            install
#   ./install.sh --dry-run  show what would change
set -eu
ROOT="$(cd "$(dirname "$0")" && pwd)"
if ! command -v brew >/dev/null 2>&1; then
  echo "Homebrew não encontrado. Instale pelo https://brew.sh e execute ./install.sh novamente." >&2
  exit 1
fi
case "${1:-}" in
  "") DRY="" ;;
  --dry-run) DRY="--dry-run" ;;
  *) echo "uso: ./install.sh [--dry-run]" >&2; exit 2 ;;
esac

if [ -n "$DRY" ]; then
  brew bundle check --file "$ROOT/Brewfile" --verbose || true
  if [ ! -d "$ROOT/node_modules/yaml" ]; then
    echo "Dependências Node ausentes: npm ci --omit=dev será necessário antes de ag setup --dry-run."
    exit 0
  fi
else
  brew bundle --no-upgrade --file "$ROOT/Brewfile"
  (cd "$ROOT" && npm ci --omit=dev --no-audit --no-fund)
fi
exec node "$ROOT/bin/ag" setup $DRY
