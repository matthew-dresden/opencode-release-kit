# opencode-release-kit

Shared, tested release and merge-gate automation for the opencode plugin repositories (`matthew-dresden/opencode-*`) and the brimcapitalgroup estate and mirror repositories. The kit holds the pieces every one of those repos would otherwise copy:

- node scripts (pure, unit-tested modules; the logic lives here, workflows stay thin),
- composite GitHub Actions that call those scripts,
- a CloudFormation template for the OIDC-to-SSM role that lets workflows fetch their App credentials without stored secrets.

Planned contents (added by later changes; this repository currently ships the foundation only):

- a verdict gate: a machine-checkable five-judge verdict marker, enforced as a required PR check,
- mechanical release and dependency markers,
- post-merge validation,
- provenance,
- mutation reports.

## Layout

| Path | What it is |
|---|---|
| `scripts/` | node scripts, one module per concern, ESM `.mjs` |
| `scripts/workflow-policy.mjs` | pure policy checks over workflow and governance files |
| `scripts/check-workflows.mjs` | CLI over the policy (`npm run check:workflows`) |
| `scripts/check-license.mjs` | Apache-2.0 LICENSE / NOTICE / `package.json` gate |
| `scripts/security/` | gitleaks kit: hook installer, shared history scan, hook tests |
| `tests/` | `node:test` suites (behavior tests, including negative fixtures) |
| `ci/` | python 3 stdlib modules: PR-title validation, version immutability |
| `githooks/` | `pre-commit` (staged scan) and `pre-push` (full-history baselined scan) |
| `actions/` | composite actions (added by later changes) |
| `infra/` | CloudFormation templates (added by later changes) |
| `.github/workflows/` | the repo's own CI, security, actionlint and CodeQL workflows |

## Using the kit from another repository

Callers pin to a full 40-character commit SHA of this repository's `main`, never to a branch or a tag:

```yaml
- uses: matthew-dresden/opencode-release-kit/actions/<name>@<full-40-hex-sha> # <ref or date of that main commit>
```

Pinning by SHA makes every caller run reviewed, immutable code. Dependabot (`github-actions` ecosystem) proposes SHA bumps in the caller. The SHA of a change is only known once it has merged to `main`; update the pin after the merge.

## Develop

Requirements: node >= 20, python 3, git, and [gitleaks](https://github.com/gitleaks/gitleaks) on `PATH` for the hooks (`brew install gitleaks`).

```sh
npm ci            # installs the pinned dev dependency (yaml) and the git hooks
npm test          # node --test over tests/
npm run test:hooks   # hook and secret-scan tests (needs gitleaks)
npm run lint      # node --check over every .mjs file
npm run check:license
npm run check:workflows
```

`npm ci` runs the `prepare` script, which sets `core.hooksPath=githooks` (skipped under `CI=true`, in a packed copy without `.git`).

Tests come first: write the failing test, capture the failure, then implement. See [CONTRIBUTING.md](CONTRIBUTING.md).

## The gates

Every pull request runs these checks (check names as emitted):

| Check | What it enforces |
|---|---|
| `pr-title` | conventional-commit PR title (`ci/validate_pr_title.py`) |
| `lint` | `node --check` on every `.mjs` |
| `test` | `npm test` |
| `license-check` | Apache-2.0 `LICENSE`, `NOTICE`, `package.json` license field |
| `workflow-policy` | workflow and governance policy (below) plus its tests |
| `version-immutability` | the `package.json` version is edited only by release automation (the release bot, named by `vars.RELEASE_BOT_LOGIN`, is exempt; unset means no one is exempt) |
| `actionlint` | actionlint over every workflow; always reports, no path filter |
| `gitleaks secret scan` | baselined full-history gitleaks scan plus the hook tests |
| `analyze (javascript-typescript)`, `analyze (actions)` | CodeQL |

The workflow policy (`scripts/workflow-policy.mjs`) fails when any workflow has an action not pinned to a full SHA (or a SHA pin without a version comment), a `run:` step without `shell: bash`, no declared `permissions`, write permissions at the workflow top level, a `${{ github.event.* }}` or `github.head_ref` expression inside a `run:` script, a `pull_request_target` workflow that checks out PR-controlled code, or an `actionlint.yml` with a `paths` filter. It also requires the core workflow files, dependabot coverage for `github-actions` and `npm`, a `CODEOWNERS` that owns `*`, `.github`, `infra`, `actions`, and the governance files.

The only dependency is the pinned dev dependency `yaml` (used by the policy checks to parse workflows reliably); the kit has no runtime dependencies.

## Security

See [SECURITY.md](SECURITY.md) and [scripts/security/README.md](scripts/security/README.md). No secrets in this repository, ever; credentials come from AWS SSM at runtime.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
