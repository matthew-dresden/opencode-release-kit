# Security kit

Enforces the house rule: no secret-shaped material (real, test, or synthetic) in code or git history, ever. Real credentials are fetched from AWS SSM at runtime; test crypto material is generated at runtime.

## Layers

1. **Local hooks** (`githooks/`)
   - `pre-commit` scans staged changes.
   - `pre-push` runs `scripts/security/scan-history.sh`: the full history of every ref, against the reviewed baseline.
2. **CI** (`.github/workflows/security.yml`, job `gitleaks secret scan`; gitleaks pinned to v8.30.1 and verified against a pinned sha256). The job runs on every push and pull request:
   - the same `scripts/security/scan-history.sh` as the hook (full history, all refs, baseline), so a missing local hook cannot skip the gate, and
   - these hook tests (`npm run test:hooks`).

   Marking it a required status check in branch protection is an owner setting.
3. **GitHub side**: secret scanning and push protection are repository settings the owner configures; they are not files here and no check in this repository verifies them.

`scan-history.sh` is the single shared command. It needs gitleaks on PATH and `.gitleaks-baseline.json` at the repo root; it fails fast (no scan) if either is missing. It runs `gitleaks detect --redact --verbose --baseline-path .gitleaks-baseline.json` over the whole history.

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

Needs gitleaks and git on PATH; no other dependencies. Each test builds a throwaway repo under the OS temp dir and generates all secret-shaped material at runtime; none is written in the source. They cover the shared scan (baselined passes; new, changed, and re-added findings block; findings only on side branches or tag-only commits block; a missing baseline or missing gitleaks fails fast), the real `githooks/pre-push` (blocks on a new finding and when the baseline is missing), the real `githooks/pre-commit` (blocks a staged secret; scans staged content only; fails fast without gitleaks), and `install-hooks.sh` (from a clone, a worktree, a directory without `.git`, and under `CI=true`; fails without setting `core.hooksPath` when gitleaks is not on PATH).

Whether the committed baseline makes the real history scan clean is not a unit test: CI runs `scan-history.sh` on the real repository.
