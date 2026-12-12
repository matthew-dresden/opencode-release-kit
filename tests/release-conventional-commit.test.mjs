// Behavior of scripts/release/conventional-commit.mjs: the PR-title parse
// (the same tables as ci/constants.py and ci/validate_pr_title.py), the bump
// ranking, strict-semver versions and tags in the estate's release-tag
// grammar (strict vMAJOR.MINOR.PATCH, no leading zeros, no suffix, the
// MAX_SAFE_INTEGER bound), and the release plan that ties them together.
// Every refusal is a typed one-liner:
// "release-plan <component>: <problem>; input=<input>; remediation=<remediation>".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MAX_SAFE_COMPONENT,
  MINOR_TYPES,
  PATCH_TYPES,
  SEMVER_PATTERN,
  bumpVersion,
  parseConventionalCommit,
  parseVersion,
  planFromTitle,
} from "../scripts/release/conventional-commit.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));

const typedError = (fn, component, input) =>
  assert.throws(fn, (error) => {
    assert.match(error.message, new RegExp(`^release-plan ${component}: `));
    if (input !== undefined) assert.ok(error.message.includes(`input=${input}`), error.message);
    assert.ok(/remediation=/.test(error.message), error.message);
    return true;
  });

describe("parseConventionalCommit (the ci/validate_pr_title.py tables)", () => {
  it("the tables do not drift from the python validator (ci/constants.py is read and compared)", () => {
    const python = readFileSync(join(ROOT, "..", "ci", "constants.py"), "utf8");
    const setFrom = (name) =>
      new Set([...new RegExp(`${name} = frozenset\\(\\s*\\{([^}]*)\\}\\s*\\)`).exec(python)[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]));
    const minorFromPython = setFrom("MINOR_TYPES");
    const patchFromPython = setFrom("PATCH_TYPES");
    const patternTypes = /r"\^\((feat[^"]+)\)"/.exec(python)[1].split("|");
    assert.deepEqual([...MINOR_TYPES].sort(), [...minorFromPython].sort(), "MINOR_TYPES drift between the mjs port and ci/constants.py");
    assert.deepEqual([...PATCH_TYPES].sort(), [...patchFromPython].sort(), "PATCH_TYPES drift between the mjs port and ci/constants.py");
    assert.deepEqual([...patternTypes].sort(), [...minorFromPython, ...patchFromPython].sort(), "the python regex no longer lists exactly the accepted types (order in the regex is irrelevant; the set must match)");
    for (const type of [...minorFromPython, ...patchFromPython]) assert.equal(parseConventionalCommit(`${type}: x`).valid, true, type);
  });

  it("parses the documented types into the documented bumps", () => {
    assert.deepEqual(parseConventionalCommit("feat: add export command"), {
      valid: true, type: "feat", scope: null, breaking: false, description: "add export command", bump: "minor",
    });
    assert.deepEqual(parseConventionalCommit("fix!: critical parse bug"), {
      valid: true, type: "fix", scope: null, breaking: true, description: "critical parse bug", bump: "major",
    });
    assert.deepEqual(parseConventionalCommit("fix(parser): handle empty input"), {
      valid: true, type: "fix", scope: "parser", breaking: false, description: "handle empty input", bump: "patch",
    });
    assert.deepEqual(parseConventionalCommit("release(repo): v1.2.3"), {
      valid: true, type: "release", scope: "repo", breaking: false, description: "v1.2.3", bump: "minor",
    });
    for (const minor of ["feat", "perf", "build", "ci", "revert", "release", "meta", "module"]) {
      assert.equal(parseConventionalCommit(`${minor}: x`).bump, "minor", minor);
    }
    for (const patch of ["fix", "chore", "docs", "style", "refactor", "test"]) {
      assert.equal(parseConventionalCommit(`${patch}: x`).bump, "patch", patch);
    }
  });

  it("rejects the non-types, malformed shapes and multi-line titles", () => {
    for (const title of ["", "   ", "add export command", "feature: x", "feat:x", "feat:: x", "feat(scope x): y", "feat: "]) {
      assert.equal(parseConventionalCommit(title).valid, false, title);
      assert.ok(parseConventionalCommit(title).error.length > 0, title);
    }
    // the python validator matches the FIRST line only
    assert.equal(parseConventionalCommit("feat: x\nbody line").valid, true);
  });

  it("keeps the scope grammar: letters, digits, underscore, slash, dash", () => {
    assert.equal(parseConventionalCommit("feat(a-b_1/c): x").scope, "a-b_1/c");
    assert.equal(parseConventionalCommit("feat(a b): x").valid, false);
  });
});

describe("parseVersion (the estate release-tag strict-semver grammar)", () => {
  it("accepts strict MAJOR.MINOR.PATCH", () => {
    assert.deepEqual(parseVersion("1.2.3"), [1, 2, 3]);
    assert.deepEqual(parseVersion("0.0.0"), [0, 0, 0]);
  });

  it("refuses everything that is not strict semver, typed", () => {
    for (const bad of ["", "v1.2.3", "1.2", "01.2.3", "1.02.3", "1.2.3-rc1", "1.2.3+meta", "99999999999999999999.0.0"]) {
      typedError(() => parseVersion(bad), "version-parse", bad);
    }
  });

  it("accepts a calendar-shaped strict semver (the estate keeps old calendar tags as history that never matches selection, not as parse errors)", () => {
    assert.deepEqual(parseVersion("2026.12.12"), [2026, 12, 12]);
  });

  it("bounds every component at Number.MAX_SAFE_INTEGER (the release-tag bound)", () => {
    assert.equal(MAX_SAFE_COMPONENT, Number.MAX_SAFE_INTEGER);
    typedError(() => parseVersion(`${Number.MAX_SAFE_INTEGER + 1}.0.0`), "version-parse", undefined);
  });

  it("exports the anchored pattern (a caller may embed it)", () => {
    assert.match("1.2.3", SEMVER_PATTERN);
    assert.doesNotMatch("v1.2.3", SEMVER_PATTERN);
    assert.doesNotMatch("1.2.3.4", SEMVER_PATTERN);
  });
});

describe("bumpVersion", () => {
  it("bumps major, minor and patch", () => {
    assert.equal(bumpVersion("1.2.3", "major"), "2.0.0");
    assert.equal(bumpVersion("1.2.3", "minor"), "1.3.0");
    assert.equal(bumpVersion("1.2.3", "patch"), "1.2.4");
    assert.equal(bumpVersion("0.0.0", "patch"), "0.0.1");
  });

  it("refuses an unknown bump level, typed", () => {
    typedError(() => bumpVersion("1.2.3", "huge"), "bump", "huge");
    typedError(() => bumpVersion("1.2.3", "none"), "bump", "none");
  });
});

describe("planFromTitle (title + current version + tag prefix -> the release plan)", () => {
  it("plans the bump, the next version and the tag", () => {
    assert.deepEqual(planFromTitle({ title: "feat: add export command", currentVersion: "1.2.3", tagPrefix: "v" }), {
      type: "feat", scope: null, breaking: false, bump: "minor", currentVersion: "1.2.3", nextVersion: "1.3.0", tag: "v1.3.0",
    });
    assert.deepEqual(planFromTitle({ title: "fix!: critical parse bug", currentVersion: "1.2.3", tagPrefix: "v" }).tag, "v2.0.0");
    assert.deepEqual(planFromTitle({ title: "chore: tidy", currentVersion: "0.0.0", tagPrefix: "v" }).tag, "v0.0.1");
  });

  it("honors a custom tag prefix (the scope-level prefixes convention)", () => {
    assert.equal(planFromTitle({ title: "feat: x", currentVersion: "1.0.0", tagPrefix: "ansible/v" }).tag, "ansible/v1.1.0");
  });

  it("refuses an invalid title, a bad current version and a bad tag prefix, typed", () => {
    typedError(() => planFromTitle({ title: "not conventional", currentVersion: "1.2.3", tagPrefix: "v" }), "title", "not conventional");
    typedError(() => planFromTitle({ title: "feat: x", currentVersion: "1.2", tagPrefix: "v" }), "version-parse", "1.2");
    typedError(() => planFromTitle({ title: "feat: x", currentVersion: "1.2.3", tagPrefix: "" }), "tag-prefix", "");
    typedError(() => planFromTitle({ title: "feat: x", currentVersion: "1.2.3", tagPrefix: "v v" }), "tag-prefix", "v v");
  });
});
