# Security kit

Enforces the house rule: no secret-shaped material (real, test, or synthetic) in code or git history, ever. Real credentials are fetched from AWS SSM at runtime; test crypto material is generated at runtime.

## Layers

1. **Local hooks** (`githooks/`)
   - `pre-commit` scans staged changes.
   - `pre-push` runs `scripts/security/scan-push-range.sh`: the commits the push transfers, against the reviewed baseline (AzDO 2982, owner approved 2026-12-08: the hook scan is scoped to the pushed range so unrelated tags and branches that are not ancestors of a pushed tip no longer block a push in a shared clone; no baseline loosening).
2. **CI** (`.github/workflows/security.yml`, job `gitleaks secret scan`; gitleaks pinned to v8.30.1 and verified against a pinned sha256). The job runs on every push and pull request:
   - the same `scripts/security/scan-history.sh` as before (full history of every ref, baseline), so a missing local hook cannot skip the gate, and
   - these hook tests (`npm run test:hooks`).

   Marking it a required status check in branch protection is an owner setting.
3. **GitHub side**: secret scanning and push protection are repository settings the owner configures; they are not files here and no check in this repository verifies them.

`scan-history.sh` is the single shared full-history command (CI only since the AzDO 2982 scoping; the pre-push hook runs `scan-push-range.sh` instead). Both need gitleaks on PATH and `.gitleaks-baseline.json` at the repo root; both fail fast (no scan) if either is missing. `scan-history.sh` runs `gitleaks detect --redact --verbose --baseline-path .gitleaks-baseline.json` over the whole history.

`scan-push-range.sh` (the pre-push hook's scan) reads git's pre-push stdin, skips deletions, and scans what the push transfers: per pushed ref, `--no-merges <pushed tip> --not <remote sha>` for an update, and `--no-merges <pushed tip> --not <remote-tracking refs>` for a creation - one `--not` for the whole exclusion list, since git's `--not` is a toggle; exclusions are normalized to resolved commit shas. Unrelated tags and branches that are not ancestors of a pushed tip are out of range anyway, so they do not re-block a push; a commit in the pushed ancestry is scanned even if a local tag or branch carries it (pinned by a test), and anything outside the pushed ranges is CI's full-history territory.

## Install the hooks

From a clone or from a git worktree, run from the checkout root:

```sh
scripts/security/install-hooks.sh
```

It sets `core.hooksPath=githooks` in the repository's shared git config (`<git-common-dir>/config`). That config is **shared by every worktree** of the repository, so installing once covers them all. It skips (exit 0) outside a git checkout (a packed copy without `.git`) and under `CI=true` (runners provision their own pinned gitleaks in the security workflow). `npm ci` runs it through the `prepare` script.

## The baseline policy

`.gitleaks-baseline.json` holds the reviewed findings that the scan tolerates. In this repository it is an empty array: there are no findings, and none is tolerated.

Rules:

- A finding anywhere in history blocks. Remove it from the change.
- Extend the baseline **only** with an owner-approved finding class, in a reviewed baseline commit. Never to silence a new finding. Never baseline a real secret.
- Purging history (`git filter-repo`) is only for real secrets and only as an owner decision.
- A failing scan is never bypassed: no `--no-verify`, no config weakening, no allowlist or ignore additions to make it pass.

Baseline matching compares the rule, file, commit, author, dates, message, entropy, and line/column ranges (and the match and secret only without `--redact`). The baseline must therefore be generated with `--redact`, and the scan runs with `--redact`.

### Regenerate and review

From the repo root, with the pinned gitleaks (v8.30.1) on PATH and without passing a baseline:

```sh
gitleaks detect --source . --redact --no-banner --report-format json --report-path .gitleaks-baseline.json
```

The command exits 1 when findings exist; that is expected, since the findings are what the file records. With no findings, gitleaks writes an empty array. Review `git diff .gitleaks-baseline.json`: every added entry must belong to an owner-approved class. Commit the baseline change on its own for review.

## Tests

```sh
npm run test:hooks    # node --test scripts/security/*.test.mjs
```

Needs gitleaks and git on PATH; no other dependencies. Each test builds a throwaway repo under the OS temp dir and generates all secret-shaped material at runtime; none is written in the source. They cover the shared full-history scan (baselined passes; new, changed, and re-added findings block; findings only on side branches or tag-only commits block; a missing baseline or missing gitleaks fails fast), the real `githooks/pre-push` (range-scoped per AzDO 2982: passes when nothing is pushed; passes a push of only deletions; blocks a finding in the pushed range; does not block a clean push when an unrelated tag carries a finding; passes a clean creation push among several unrelated finding-bearing refs; passes a creation push in a clone whose fetched remote-tracking refs carry findings; blocks a finding on a brand-new branch; blocks a finding-carrying creation push even when a local tag marks its tip; blocks a genuinely new finding beyond the fetched remote-tracking refs; scans a creation-style push whose remote sha is unknown to this clone; scans the creation half of a mixed update-plus-creation push; skips deletions while scanning the other refs; fails fast on a malformed local or remote sha, a missing baseline, and a missing gitleaks), the real `githooks/pre-commit` (blocks a staged secret; scans staged content only; fails fast without gitleaks), and `install-hooks.sh` (from a clone, a worktree, a directory without `.git`, and under `CI=true`; fails without setting `core.hooksPath` when gitleaks is not on PATH).

Whether the committed baseline makes the real history scan clean is not a unit test: CI runs `scan-history.sh` on the real repository.
