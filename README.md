# opencode-release-kit

Shared, tested release and merge-gate automation for the opencode plugin repositories (`matthew-dresden/opencode-*`) and the brimcapitalgroup estate and mirror repositories. The kit's purpose is to hold, once, the pieces every one of those repos would otherwise copy.

## Status

This repository currently ships the **foundation only**: governance files, the repo's own CI, the secret-scanning kit, the PR-title and version-immutability checks, and a tested policy gate over workflows and governance files (`npm run check:workflows`).

**Planned, not present yet** (later changes add them; nothing below exists in the tree today):

- composite GitHub Actions under `actions/` that call tested node scripts,
- a CloudFormation template under `infra/` for the OIDC-to-SSM role that lets workflows fetch their App credentials without stored secrets,
- a verdict gate: a machine-checkable five-judge verdict marker, enforced as a required PR check,
- mechanical release and dependency markers,
- post-merge validation,
- provenance,
- mutation reports.

## Layout

| Path | State | What it is |
|---|---|---|
| `scripts/workflow-policy.mjs` | present | pure policy checks over workflow, composite-action and governance files |
| `scripts/check-workflows.mjs` | present | CLI over the policy (`npm run check:workflows`) |
| `scripts/check-license.mjs` | present | Apache-2.0 LICENSE / NOTICE / `package.json` gate |
| `scripts/security/` | present | gitleaks kit: hook installer, shared history scan, hook tests |
| `tests/` | present | `node:test` suites (behavior tests, including negative fixtures) |
| `ci/` | present | python 3 stdlib modules: PR-title validation, version immutability |
| `githooks/` | present | `pre-commit` (staged scan) and `pre-push` (full-history baselined scan) |
| `.github/workflows/` | present | the repo's own CI, security, actionlint and CodeQL workflows |
| `actions/` | **planned** | composite actions (does not exist yet; the policy already scans any `action.yml`/`action.yaml` under `actions/` and `.github/` once it exists) |
| `infra/` | **planned** | CloudFormation templates (does not exist yet) |

## Using the kit from another repository

No composite action is published yet. Once the first one lands, callers pin to a full 40-character commit SHA of this repository's `main`, never to a branch or a tag:

```yaml
# illustrative: this path does not exist until the first action is added
- uses: matthew-dresden/opencode-release-kit/actions/<name>@<full-40-hex-sha> # <ref or date of that main commit>
```

Pinning by SHA makes every caller run reviewed, immutable code. Dependabot (`github-actions` ecosystem) proposes SHA bumps in the caller. The SHA of a change is only known once it has merged to `main`; update the pin after the merge.

## Develop

Requirements: node >= 20, python 3 (stdlib only), git, and [gitleaks](https://github.com/gitleaks/gitleaks) on `PATH` for the hooks (`brew install gitleaks`).

```sh
npm ci               # installs the pinned dev dependency (yaml) and the git hooks
npm test             # node --test over tests/
npm run test:hooks   # hook and secret-scan tests (needs gitleaks)
npm run lint         # node --check over every .mjs file
npm run check:license
npm run check:workflows
```

`npm ci` runs the `prepare` script, which sets `core.hooksPath=githooks` (skipped under `CI=true` and in a packed copy without `.git`).

Tests come first: write the failing test, capture the failure, then implement. See [CONTRIBUTING.md](CONTRIBUTING.md).

## The gates

Every pull request runs these checks (check names as emitted):

| Check | What it enforces |
|---|---|
| `pr-title` | conventional-commit PR title (`ci/validate_pr_title.py`) |
| `lint` | `node --check` on every `.mjs` |
| `test` | `npm test` |
| `license-check` | `LICENSE` contains the Apache License text, `NOTICE` exists, `package.json` license is exactly `Apache-2.0` |
| `workflow-policy` | `npm run check:workflows` and the policy tests (below) |
| `version-immutability` | the `package.json` version is edited only by release automation (the release bot, named by `vars.RELEASE_BOT_LOGIN`, is exempt; unset means no one is exempt) |
| `actionlint` | actionlint over every workflow; always reports, no path filter |
| `gitleaks secret scan` | baselined full-history gitleaks scan plus the hook tests |
| `analyze (javascript-typescript)`, `analyze (actions)` | CodeQL |

### What the workflow policy enforces

`scripts/workflow-policy.mjs` checks every `.yml`/`.yaml` file in `.github/workflows/` (the extension matches in any case, so `CI.YML` counts) and every composite action file: any file named `action.yml` or `action.yaml` (the name matches in any case) found recursively under `actions/` and under `.github/` (so `.github/actions/**` and anything below `.github/workflows/` too). The policy does not case-fold directory names, and an absent `actions/` or `.github/` is fine. A composite action that cannot be parsed makes the policy throw, naming the file. A violation fails `npm run check:workflows` and the `workflow-policy` job.

Workflows and composite actions (step rules):

- every `uses:` is pinned to a full 40-hex commit SHA (docker images to a `sha256` digest) and a SHA pin carries a trailing `# vX.Y.Z` comment on the same line as `uses:`; local `./` actions are exempt,
- every `run:` step sets `shell: bash` explicitly,
- no attacker-controllable expression (`github.event.*`, `github.head_ref`, `github.ref_name`, `github.ref`, `github.actor`, `github.triggering_actor`, `inputs.*`, the bare `github` object, any bracket form) and no value copied through `env.*`, `steps.*.outputs.*` or `needs.*.outputs.*` inside a `run:` script or a `with.script` input (`${{ }}` is expanded into the script text, so a copied value is the same injection); pass it through the step's own `env:` and read it as `"$VAR"`. `matrix.*`, `steps.*.outcome` and `needs.*.result` are not flagged,
- every `actions/checkout` sets `persist-credentials: false`,
- every `curl` in a script passes `--proto '=https'` and `--tlsv1.2` (or `1.3`).

Workflows only (job rules):

- permissions are declared (top level or on every job), nothing at the top level grants a write scope, and no job uses `write-all`,
- `runs-on` is a literal GitHub-hosted label (`ubuntu-*`, `windows-*`, `macos-*`, `ubuntu-slim`); no self-hosted or custom label. A `${{ matrix.x }}` runner is resolved against the literal values in `strategy.matrix` (the list and `include`); an unresolvable one is rejected,
- every `container` and `services.*.image` is pinned by an `@sha256:<64 hex>` digest,
- no job passes `secrets: inherit`,
- these privileged-context triggers are denied by default (rule `privileged-trigger`, one violation per trigger in this order, matched case-insensitively in the string, list and mapping forms of `on`): `pull_request_target`, `workflow_run`, `issue_comment`, `issues`, `discussion`, `discussion_comment`, `pull_request_review`, `pull_request_review_comment`, `repository_dispatch`, `gollum`, `fork`, `watch`. The criterion: the event runs in the base repository's default-branch context, with its secrets and a write-capable token, and is triggerable by, or carries free text authored by, an actor without write access (a fork contributor, an issue or comment author, a `repository_dispatch` `client_payload` sender, a wiki editor, or any GitHub user for `fork` and `watch`). Use `pull_request` (no secrets, read-only token for forks) instead. Deliberately not denied:
  - `pull_request`: fork-safe, no secrets and a read-only token,
  - `push`, `create`, `delete`, `release`, `workflow_dispatch`, `workflow_call`, `schedule`, `merge_group`: they need write access or are not externally triggerable,
  - `check_run`, `check_suite`, `status`, `deployment_status`, `registry_package`: produced by apps and CI, not by outside actors.

  Only a workflow file base name in `PRIVILEGED_TRIGGER_ALLOWLIST` (`scripts/workflow-policy.mjs`) may use one; that list is empty today, and adding an entry is an owner-approved, reviewed change, like the gitleaks baseline. `checkWorkflow(file, text, { privilegedAllowlist })` accepts an allowlist for the module's own tests and for programs that embed the module; it defaults to the empty `PRIVILEGED_TRIGGER_ALLOWLIST`, and `scripts/check-workflows.mjs` never passes it, so the CLI cannot be given an allowlist (not by argument, not by environment),
- a workflow whose `on` cannot be read makes the policy throw an error that names the file (`npm run check:workflows` exits non-zero with that error; it is not a listed violation): `on` missing or null, an empty or whitespace-only string, `[]`, `{}`, a number or boolean, or a list entry that is not a non-empty string (number, boolean, null, mapping, nested list),
- no YAML merge key (`<<`) in `on` (rule `on-merge-key`): a merge can hide triggers behind an alias, so spell the triggers out. The triggers a merge contributes (`<<: *base` or `<<: [*a, *b]`) are still evaluated by the privileged-trigger rules, so a hidden `pull_request_target` is reported as well. A merge key elsewhere in a workflow (for example in a job's `env`) is not affected,
- even an allowlisted workflow with a privileged trigger (rule `privileged-trigger-checkout`) does not check out the PR head (ref or repository), does not take a checkout `ref`/`repository` from an `env`/`steps`/`needs` value (it cannot be proven not to be PR-controlled), and does not run `gh pr checkout` or `git fetch`/`checkout`/`switch`/`pull`/`merge` of a PR ref in a `run:` body,
- `actionlint.yml` has no `paths`/`paths-ignore` filter on any trigger.

Repository files:

- the workflow files `ci.yml`, `actionlint.yml`, `security.yml`, `codeql.yml` exist,
- every file in the `GOVERNANCE_FILES` list (README, LICENSE, NOTICE, SECURITY, CONTRIBUTING, CHANGELOG, `.editorconfig`, `.gitignore`, the gitleaks config and baseline, CODEOWNERS, dependabot config, PR and issue templates, the hooks and the security kit) exists and is non-empty,
- `dependabot.yml` covers `github-actions` and `npm` for `/` and every update entry sets a `cooldown`,
- `CODEOWNERS` has a `*` rule with an owner and explicit lines for `.github`, `infra` and `actions`,
- gitleaks hygiene: no root `.gitleaksignore`, no inline gitleaks allow marker in any file, `.gitleaks-baseline.json` is exactly `[]` (growing it is an owner-approved change), `.gitleaks.toml` has `[extend]` with `useDefault = true`.

Not enforced by the policy (convention, reviewed by hand): `set -euo pipefail` in multi-line scripts, `permissions: {}` as the specific top-level value, least privilege of each job's scopes beyond "no `write-all`", free GitHub features only. See [CONTRIBUTING.md](CONTRIBUTING.md).

The only dependency is the pinned dev dependency `yaml` (used by the policy checks to parse workflows reliably); the kit has no runtime dependencies.

## Security

See [SECURITY.md](SECURITY.md) and [scripts/security/README.md](scripts/security/README.md). No secrets in this repository, ever; credentials come from AWS SSM at runtime.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
