#!/usr/bin/env bash
set -euo pipefail

PROFILE="${DSH_PROFILE:-desktop}"
SOURCE="${DSH_GITDECK_SOURCE:-github:hulibuld/dsh-gitdeck}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      PROFILE="$2"
      shift 2
      ;;
    --source)
      SOURCE="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: install.sh [--profile desktop|web] [--source github:hulibuld/dsh-gitdeck]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if ! command -v dsh >/dev/null 2>&1; then
  echo "Error: 'dsh' command not found in PATH." >&2
  exit 1
fi

echo "Installing dsh-gitdeck into profile '${PROFILE}' from '${SOURCE}'..."
dsh plugin --profile "${PROFILE}" add "${SOURCE}"
echo "Done. Fully quit and reopen DSH (${PROFILE}) to load dsh-gitdeck."
