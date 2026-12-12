#!/bin/sh
# The CI full-history secret-scan gate (.github/workflows/security.yml). Since
# the AzDO 2982 scoping the pre-push hook runs scripts/security/
# scan-push-range.sh (the pushed range, same baseline) instead; this script
# remains the full-history backstop over every ref. Scans the full history of
# every ref and reports only findings that are NOT in the reviewed baseline
# (.gitleaks-baseline.json). The baseline is matched with --redact, so the scan
# must run with --redact too (see scripts/security/README.md).
set -eu

top="$(git rev-parse --show-toplevel)"
baseline="$top/.gitleaks-baseline.json"

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "scan-history: gitleaks is not on PATH. Install it (e.g. 'brew install gitleaks'), then retry." >&2
  exit 1
fi

if [ ! -f "$baseline" ]; then
  echo "scan-history: required baseline file is missing: $baseline" >&2
  echo "scan-history: refusing to scan without the reviewed baseline; see scripts/security/README.md." >&2
  exit 1
fi

exec gitleaks detect --source "$top" --redact --verbose --baseline-path "$baseline"
