// Tests for the baselined secret-scan gate: scripts/security/scan-history.sh,
// githooks/pre-push and scripts/security/install-hooks.sh.
//
// Every test builds a throwaway git repo under os.tmpdir(). All secret-shaped
// material is generated at runtime; no secret-shaped literal exists in this
// file. Requires gitleaks on PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const scanScript = join(here, "scan-history.sh");
const installScript = join(here, "install-hooks.sh");
const prePushHook = join(repoRoot, "githooks", "pre-push");
const preCommitHook = join(repoRoot, "githooks", "pre-commit");

const BASELINE_FILE = ".gitleaks-baseline.json";
// gitleaks exits 1 when it reports findings.
const LEAKS_FOUND_EXIT = 1;

// Upper bound for the secret generation; exhausting it means the generator or
// the gitleaks rule is broken, which must fail loudly.
const MAX_GENERATION_ATTEMPTS = 1000;

const created = [];

function hermeticEnv(home) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Gate Test",
    GIT_AUTHOR_EMAIL: "gate-test@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Gate Test",
    GIT_COMMITTER_EMAIL: "gate-test@example.invalid",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
}

function run(command, args, { cwd, env }) {
  return spawnSync(command, args, { cwd, env, encoding: "utf8" });
}

function mustRun(command, args, ctx) {
  const result = run(command, args, ctx);
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed (${result.status}): ${result.stderr}`,
  );
  return result;
}

async function makeTempDir(label) {
  const dir = await mkdtemp(join(tmpdir(), `gate-test-${label}-`));
  created.push(dir);
  return dir;
}

let probeDir;

// One scratch dir, created on first use, shared by every generation probe.
function getProbeDir() {
  if (probeDir === undefined) {
    probeDir = mkdtempSync(join(tmpdir(), "gate-test-probe-"));
    created.push(probeDir);
  }
  return probeDir;
}

// A fresh runtime-generated generic-api-key-shaped value. gitleaks' rule drops
// some random values (stopword substrings), so each candidate is probed with
// gitleaks itself and regenerated until it is certain to be reported.
function generateSecretValue() {
  const dir = getProbeDir();
  const env = { PATH: process.env.PATH };
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt += 1) {
    const value = randomBytes(24).toString("base64url");
    writeFileSync(join(dir, "probe.conf"), secretLine(value));
    const probe = run(
      "gitleaks",
      ["detect", "--source", dir, "--no-git", "--no-banner", "--redact"],
      { cwd: dir, env },
    );
    if (probe.status === LEAKS_FOUND_EXIT) return value;
    assert.equal(probe.status, 0, `gitleaks probe failed: ${probe.stderr}`);
  }
  throw new Error(`no gitleaks-detectable secret value after ${MAX_GENERATION_ATTEMPTS} attempts`);
}

function secretLine(value) {
  return `api_key = "${value}"\n`;
}

async function makeRepo(label) {
  const dir = await makeTempDir(label);
  const home = await makeTempDir(`${label}-home`);
  const ctx = { cwd: dir, env: hermeticEnv(home) };
  mustRun("git", ["init", "--quiet", "--initial-branch=main"], ctx);
  mustRun("git", ["config", "commit.gpgsign", "false"], ctx);
  return { dir, ctx };
}

function commitFile(repo, relPath, content, message) {
  return writeFile(join(repo.dir, relPath), content).then(() => {
    mustRun("git", ["add", relPath], repo.ctx);
    mustRun("git", ["commit", "--quiet", "-m", message], repo.ctx);
  });
}

// Commits a new finding on a ref that is not checked out afterwards, then
// returns to main: "branch" leaves a side branch, "tag" leaves only a tag whose
// commit is on no branch.
async function commitOffMain(repo, kind, relPath, content) {
  if (kind === "branch") {
    mustRun("git", ["checkout", "--quiet", "-b", "side"], repo.ctx);
  } else {
    mustRun("git", ["checkout", "--quiet", "--detach"], repo.ctx);
  }
  await commitFile(repo, relPath, content, "off-main finding");
  if (kind === "tag") mustRun("git", ["tag", "orphan-tag"], repo.ctx);
  mustRun("git", ["checkout", "--quiet", "main"], repo.ctx);
  const containing = mustRun("git", ["branch", "--contains", kind === "tag" ? "orphan-tag" : "side"], repo.ctx);
  assert.equal(
    containing.stdout.includes("main"),
    false,
    "the off-main commit must not be reachable from main",
  );
}

// A PATH holding only the named tools (symlinks; sh and git always, plus
// extraTools such as cat for the install message), so gitleaks is unreachable.
async function pathWithoutGitleaks(extraTools = []) {
  const binDir = await makeTempDir("bin");
  for (const tool of ["sh", "git", ...extraTools]) {
    const resolved = mustRun("sh", ["-c", `command -v ${tool}`], {
      cwd: binDir,
      env: { PATH: process.env.PATH },
    }).stdout.trim();
    await symlink(resolved, join(binDir, tool));
  }
  const probe = run("sh", ["-c", "command -v gitleaks"], { cwd: binDir, env: { PATH: binDir } });
  assert.notEqual(probe.status, 0, "gitleaks must be unreachable on the restricted PATH");
  return binDir;
}

function generateBaseline(repo) {
  const result = run(
    "gitleaks",
    [
      "detect",
      "--source",
      repo.dir,
      "--redact",
      "--no-banner",
      "--exit-code",
      "0",
      "--report-format",
      "json",
      "--report-path",
      join(repo.dir, BASELINE_FILE),
    ],
    repo.ctx,
  );
  assert.equal(result.status, 0, `baseline generation failed: ${result.stderr}`);
}

// A repo whose history holds one runtime-generated finding, baselined.
async function makeBaselinedRepo(label) {
  const repo = await makeRepo(label);
  const value = generateSecretValue();
  await commitFile(repo, "app.conf", secretLine(value), "add config");
  generateBaseline(repo);
  return { repo, value };
}

function scan(repo) {
  return run("sh", [scanScript], repo.ctx);
}

function output(result) {
  return `${result.stdout}${result.stderr}`;
}

after(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("scan-history.sh", () => {
  it("passes when every finding in history is baselined", async () => {
    const { repo } = await makeBaselinedRepo("baselined");
    const result = scan(repo);
    assert.equal(result.status, 0, output(result));
  });

  it("blocks a new, different secret-shaped string and never prints it", async () => {
    const { repo } = await makeBaselinedRepo("new-finding");
    const fresh = generateSecretValue();
    await commitFile(repo, "other.conf", secretLine(fresh), "add another config");
    const result = scan(repo);
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /leaks found: 1\b/);
    assert.ok(!output(result).includes(fresh), "scan output must not contain the secret value");
  });

  it("lists the location of a new finding (verbose output) without the value", async () => {
    const { repo } = await makeBaselinedRepo("location");
    const fresh = generateSecretValue();
    await commitFile(repo, "other.conf", secretLine(fresh), "add another config");
    const result = scan(repo);
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /File:\s+other\.conf/);
    assert.match(output(result), /Line:\s+1\b/);
    assert.ok(!output(result).includes(fresh));
  });

  it("works from a subdirectory of the repository (cwd independent): passes when baselined", async () => {
    const { repo } = await makeBaselinedRepo("subdir-pass");
    await mkdir(join(repo.dir, "deep", "er"), { recursive: true });
    const result = run("sh", [scanScript], { cwd: join(repo.dir, "deep", "er"), env: repo.ctx.env });
    assert.equal(result.status, 0, output(result));
  });

  it("works from a subdirectory of the repository (cwd independent): blocks a new finding", async () => {
    const { repo } = await makeBaselinedRepo("subdir-block");
    const fresh = generateSecretValue();
    await commitFile(repo, "other.conf", secretLine(fresh), "add another config");
    await mkdir(join(repo.dir, "deep"), { recursive: true });
    const result = run("sh", [scanScript], { cwd: join(repo.dir, "deep"), env: repo.ctx.env });
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /leaks found: 1\b/);
  });

  it("blocks a baselined line that is changed in a new commit", async () => {
    const { repo, value } = await makeBaselinedRepo("changed");
    await commitFile(repo, "app.conf", `${secretLine(value).trimEnd()} # changed\n`, "change line");
    const result = scan(repo);
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /leaks found: 1\b/);
    assert.ok(!output(result).includes(value), "scan output must not contain the secret value");
  });

  it("blocks the baselined string re-added on a different line and commit", async () => {
    const { repo, value } = await makeBaselinedRepo("re-added");
    await commitFile(repo, "again.conf", `# header\n${secretLine(value)}`, "re-add line");
    const result = scan(repo);
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /leaks found: 1\b/);
    assert.ok(!output(result).includes(value), "scan output must not contain the secret value");
  });

  it("fails fast naming the missing baseline file and performs no scan", async () => {
    const repo = await makeRepo("no-baseline");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const result = scan(repo);
    assert.equal(result.status, 1, output(result));
    assert.ok(result.stderr.includes(BASELINE_FILE), output(result));
    assert.match(result.stderr, /refusing to scan/);
    assert.doesNotMatch(output(result), /leaks found|commits scanned/, "gitleaks must not have run");
  });
});

describe("scan-history.sh regression pins", () => {
  it("fails and names gitleaks when gitleaks is not on PATH", async () => {
    const { repo } = await makeBaselinedRepo("no-gitleaks");
    const binDir = await pathWithoutGitleaks();
    const result = run(join(binDir, "sh"), [scanScript], { cwd: repo.dir, env: { ...repo.ctx.env, PATH: binDir } });
    assert.equal(result.status, 1, output(result));
    assert.match(result.stderr, /gitleaks is not on PATH/);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(output(result), /leaks found|commits scanned/, "gitleaks must not have run");
  });

  for (const kind of ["branch", "tag"]) {
    it(`blocks a new finding that exists only on a non-checked-out ${kind}`, async () => {
      const { repo } = await makeBaselinedRepo(`off-main-${kind}`);
      const fresh = generateSecretValue();
      await commitOffMain(repo, kind, "side.conf", secretLine(fresh));
      const result = scan(repo);
      assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
      assert.match(output(result), /leaks found: 1\b/);
      assert.ok(!output(result).includes(fresh), "scan output must not contain the secret value");
    });
  }
});

describe("githooks/pre-push without a baseline", () => {
  it("blocks the push and names the missing baseline", async () => {
    const repo = await makeRepo("hook-no-baseline");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const result = run("sh", [prePushHook], repo.ctx);
    assert.equal(result.status, 1, output(result));
    assert.match(result.stderr, /PUSH BLOCKED/);
    assert.ok(output(result).includes(BASELINE_FILE), output(result));
    assert.doesNotMatch(output(result), /leaks found|commits scanned/, "gitleaks must not have run");
  });
});

describe("githooks/pre-push", () => {
  it("passes on the baselined state and blocks after a new finding", async () => {
    const { repo } = await makeBaselinedRepo("hook");
    const clean = run("sh", [prePushHook], repo.ctx);
    assert.equal(clean.status, 0, output(clean));

    const fresh = generateSecretValue();
    await commitFile(repo, "other.conf", secretLine(fresh), "add another config");
    const blocked = run("sh", [prePushHook], repo.ctx);
    assert.equal(blocked.status, 1, output(blocked));
    assert.match(output(blocked), /leaks found: 1\b/);
    assert.match(output(blocked), /PUSH BLOCKED/);
    assert.ok(!output(blocked).includes(fresh), "hook output must not contain the secret value");
  });
});

describe("scan-history.sh with the repository's own .gitleaks.toml (custom PEM rule)", () => {
  // The header is assembled at runtime so no PEM-shaped literal exists in the source.
  const pemHeader = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");

  async function makePemRepo(label, { withPem }) {
    const repo = await makeRepo(label);
    await writeFile(join(repo.dir, ".gitleaks.toml"), readFileSync(join(repoRoot, ".gitleaks.toml"), "utf8"));
    await writeFile(join(repo.dir, BASELINE_FILE), "[]\n");
    mustRun("git", ["add", ".gitleaks.toml", BASELINE_FILE], repo.ctx);
    mustRun("git", ["commit", "--quiet", "-m", "config"], repo.ctx);
    if (withPem) await commitFile(repo, "key.txt", `${pemHeader}\n`, "add a pem header");
    return repo;
  }

  it("passes on a repository with the config and no PEM header", async () => {
    const repo = await makePemRepo("pem-clean", { withPem: false });
    const result = scan(repo);
    assert.equal(result.status, 0, output(result));
  });

  it("blocks a PEM header from the repository root and names the custom rule", async () => {
    const repo = await makePemRepo("pem-root", { withPem: true });
    const result = scan(repo);
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /pem-private-key-block/);
    assert.match(output(result), /File:\s+key\.txt/);
  });

  it("blocks a PEM header when scanned from a subdirectory (the config is found at the repository root)", async () => {
    const repo = await makePemRepo("pem-subdir", { withPem: true });
    await mkdir(join(repo.dir, "deep", "er"), { recursive: true });
    const result = run("sh", [scanScript], { cwd: join(repo.dir, "deep", "er"), env: repo.ctx.env });
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /pem-private-key-block/);
  });

  it("does not block the same PEM header when the config is absent (proving the rule comes from .gitleaks.toml)", async () => {
    const repo = await makeRepo("pem-no-config");
    await writeFile(join(repo.dir, BASELINE_FILE), "[]\n");
    mustRun("git", ["add", BASELINE_FILE], repo.ctx);
    await commitFile(repo, "key.txt", `${pemHeader}\n`, "add a pem header");
    const result = scan(repo);
    assert.equal(result.status, 0, output(result));
  });
});

describe("githooks/pre-commit", () => {
  async function stage(repo, relPath, content) {
    await writeFile(join(repo.dir, relPath), content);
    mustRun("git", ["add", relPath], repo.ctx);
  }

  it("blocks a staged secret, says COMMIT BLOCKED with remediation, and never prints the value", async () => {
    const repo = await makeRepo("pre-commit-block");
    const value = generateSecretValue();
    await stage(repo, "app.conf", secretLine(value));
    const result = run("sh", [preCommitHook], repo.ctx);
    assert.equal(result.status, 1, output(result));
    assert.match(result.stderr, /COMMIT BLOCKED/);
    assert.match(result.stderr, /Remediation:/);
    assert.match(result.stderr, /AWS SSM/);
    assert.match(output(result), /leaks found: 1\b/);
    assert.match(output(result), /File:\s+app\.conf/);
    assert.ok(!output(result).includes(value), "hook output must not contain the secret value");
  });

  it("passes a clean staged change", async () => {
    const repo = await makeRepo("pre-commit-clean");
    await stage(repo, "readme.txt", "hello\n");
    const result = run("sh", [preCommitHook], repo.ctx);
    assert.equal(result.status, 0, output(result));
    assert.doesNotMatch(output(result), /COMMIT BLOCKED/);
  });

  it("scans only staged content: an unstaged secret in a tracked file does not block", async () => {
    const repo = await makeRepo("pre-commit-unstaged");
    await commitFile(repo, "app.conf", "mode = test\n", "init");
    await stage(repo, "readme.txt", "hello\n");
    await writeFile(join(repo.dir, "app.conf"), secretLine(generateSecretValue()));
    const result = run("sh", [preCommitHook], repo.ctx);
    assert.equal(result.status, 0, output(result));
  });

  it("scans only staged content: an untracked secret file does not block", async () => {
    const repo = await makeRepo("pre-commit-untracked");
    await stage(repo, "readme.txt", "hello\n");
    await writeFile(join(repo.dir, "loose.conf"), secretLine(generateSecretValue()));
    const result = run("sh", [preCommitHook], repo.ctx);
    assert.equal(result.status, 0, output(result));
  });

  it("blocks a secret staged in a modification of a tracked file", async () => {
    const repo = await makeRepo("pre-commit-modified");
    await commitFile(repo, "app.conf", "mode = test\n", "init");
    await stage(repo, "app.conf", secretLine(generateSecretValue()));
    const result = run("sh", [preCommitHook], repo.ctx);
    assert.equal(result.status, 1, output(result));
    assert.match(output(result), /COMMIT BLOCKED/);
  });

  it("fails with the install message and no scan when gitleaks is not on PATH", async () => {
    const repo = await makeRepo("pre-commit-no-gitleaks");
    await stage(repo, "readme.txt", "hello\n");
    const binDir = await pathWithoutGitleaks(["cat"]);
    const result = run(join(binDir, "sh"), [preCommitHook], { cwd: repo.dir, env: { ...repo.ctx.env, PATH: binDir } });
    assert.equal(result.status, 1, output(result));
    assert.match(result.stderr, /gitleaks is not on PATH\. Install it \(e\.g\. 'brew install gitleaks'\), then retry\./);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(output(result), /COMMIT BLOCKED|leaks found|commits scanned/);
  });
});

describe("install-hooks.sh", () => {
  function hooksPath(ctx) {
    const result = run("git", ["config", "--get", "core.hooksPath"], ctx);
    return result.status === 0 ? result.stdout.trim() : null;
  }

  it("installs from a plain clone", async () => {
    const origin = await makeRepo("clone-origin");
    await commitFile(origin, "readme.txt", "hello\n", "init");
    const cloneDir = join(await makeTempDir("clone-dest"), "clone");
    mustRun("git", ["clone", "--quiet", origin.dir, cloneDir], origin.ctx);
    const ctx = { cwd: cloneDir, env: origin.ctx.env };
    const result = run("sh", [installScript], ctx);
    assert.equal(result.status, 0, output(result));
    assert.equal(hooksPath(ctx), "githooks");
    assert.match(result.stdout, /Hooks installed \(core\.hooksPath=githooks\); gitleaks \d+\.\d+\.\d+ detected\./);
  });

  it("fails (and says nothing was installed) when .git is not a usable repository", async () => {
    const dir = await makeTempDir("broken-git");
    await mkdir(join(dir, ".git"));
    const ctx = { cwd: dir, env: hermeticEnv(dir) };
    const result = run("sh", [installScript], ctx);
    assert.notEqual(result.status, 0, output(result));
    assert.doesNotMatch(output(result), /Hooks installed/);
  });

  it("installs from a git worktree where .git is a file", async () => {
    const repo = await makeRepo("worktree-main");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const worktreeDir = join(await makeTempDir("worktree-dest"), "wt");
    mustRun("git", ["worktree", "add", "--quiet", "-b", "wt-branch", worktreeDir], repo.ctx);
    const ctx = { cwd: worktreeDir, env: repo.ctx.env };
    const result = run("sh", [installScript], ctx);
    assert.equal(result.status, 0, output(result));
    assert.equal(hooksPath(ctx), "githooks");
    assert.match(output(result), /shared/i);
  });

  it("fails with the install message and sets nothing when gitleaks is not on PATH", async () => {
    const repo = await makeRepo("install-no-gitleaks");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const binDir = await pathWithoutGitleaks(["cat"]);
    const ctx = { cwd: repo.dir, env: { ...repo.ctx.env, PATH: binDir } };
    const result = run(join(binDir, "sh"), [installScript], ctx);
    assert.notEqual(result.status, 0, output(result));
    assert.match(result.stderr, /gitleaks is not on PATH\. Install it before installing hooks/);
    assert.equal(hooksPath(ctx), null);
  });

  it("skips and sets nothing under CI=true even without gitleaks (checkout context)", async () => {
    const repo = await makeRepo("install-ci");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const binDir = await pathWithoutGitleaks(["cat"]);
    const ctx = { cwd: repo.dir, env: { ...repo.ctx.env, PATH: binDir, CI: "true" } };
    const result = run(join(binDir, "sh"), [installScript], ctx);
    assert.equal(result.status, 0, output(result));
    assert.match(output(result), /CI detected; skipping git hooks install/);
    assert.equal(hooksPath(ctx), null);
  });

  it("CI=false is not CI: without gitleaks it fails with the install message and sets nothing", async () => {
    const repo = await makeRepo("install-ci-false");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const binDir = await pathWithoutGitleaks(["cat"]);
    const ctx = { cwd: repo.dir, env: { ...repo.ctx.env, PATH: binDir, CI: "false" } };
    const result = run(join(binDir, "sh"), [installScript], ctx);
    assert.equal(result.status, 1, output(result));
    assert.match(result.stderr, /gitleaks is not on PATH\. Install it before installing hooks/);
    assert.doesNotMatch(output(result), /CI detected/);
    assert.equal(hooksPath(ctx), null);
  });

  it("skips and sets nothing when there is no .git", async () => {
    const dir = await makeTempDir("no-git");
    await mkdir(join(dir, "pkg"));
    const ctx = { cwd: join(dir, "pkg"), env: hermeticEnv(dir) };
    const result = run("sh", [installScript], ctx);
    assert.equal(result.status, 0, output(result));
    assert.match(output(result), /skipped/);
    assert.equal(hooksPath(ctx), null);
  });
});
