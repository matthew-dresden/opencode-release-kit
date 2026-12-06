<!--
PR title: conventional commit, e.g. `feat(gate): add the verdict check`
(types: feat fix chore docs style refactor test perf build ci revert release meta module; `!` for breaking).
Open PRs as drafts first. One PR at a time.
-->

## Summary

What changes and why (the problem, not the diff).

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Breaking change
- [ ] Documentation only
- [ ] CI / tooling / dependencies

## Related issues

Fixes #

## Changes manifest

List every file touched, grouped. Critical files get one line each saying what
changed and why; reviewers scrutinize these.

**Critical files** (workflows, dependabot, `package.json` / lock files, hooks, security config, `.github/**`, `infra/**`, `actions/**`, linter config):

- `path` - what and why

**Other files:**

- `path` - what and why

## Verification

- [ ] Tests were written first and failed before the implementation (red captured)
- [ ] `npm test` passes
- [ ] `npm run test:hooks` passes (needs gitleaks)
- [ ] `npm run lint` passes
- [ ] `npm run check:license` passes
- [ ] `npm run check:workflows` passes
- [ ] Docs (README, CONTRIBUTING, security README) are updated for this change
- [ ] No secrets, no hooks bypassed, no suppression annotations added

Evidence (commands and results):

```
```

## Breaking changes and migration

None / describe what breaks for callers pinned to a SHA and how they migrate.
