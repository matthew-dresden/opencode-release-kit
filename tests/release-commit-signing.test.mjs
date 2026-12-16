// The signed-release-commits capability, byte-level: the commit-object
// builder follows git's commit object format exactly (tree, parents in
// order, author, committer, blank line, message; dates as "<epoch> +0000"),
// the SSH signature rides the gpgsig header with space-prefixed
// continuation lines, and the signature is produced by ssh-keygen -Y sign
// (namespace git) over the object text minus the gpgsig header - the bytes
// GitHub reconstructs server-side when the REST commit POST carries the
// signature field. The proof runs against the REAL tools on ephemeral keys
// minted at runtime (no test carries key material): a known-key signature
// verifies through `ssh-keygen -Y verify`, a tampered payload does not, and
// the signed object text round-trips through `git hash-object` /
// `git cat-file` on a scratch repository and verifies through
// `git verify-commit` with gpg.format=ssh. The flag stays opt-in: with
// signing off, the publish path's commit POST body is byte-identical to
// the unsigned pipeline's.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { buildCommitObjectText, attachCommitSignatureHeader, signingFromEnv, CommitSigningError, prepareSignedCommit, signCommitObject } from "../scripts/release/commit-signing.mjs";
import { publishReleaseBranch, ReleaseBranchError } from "../scripts/release/release-branch.mjs";
import { runCli } from "../scripts/release/release-pr.mjs";

after(cleanupScratch);

const created = [];
const scratch = (label) => {
  const dir = mkdtempSync(join(tmpdir(), `${label}-`));
  created.push(dir);
  return dir;
};
function cleanupScratch() {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
}

// The fixed signing identity of this suite: one UTC date, hard-coded epoch
// (Math.floor(Date.parse("2026-12-16T00:00:00Z") / 1000) === 1797379200).
const DATE = "2026-12-16T00:00:00Z";
const EPOCH = 1797379200;
const IDENTITY = { name: "release-kit bot", email: "release-bot@lanek4.invalid", date: DATE };
const TREE = "1".repeat(40);
const PARENT = "2".repeat(40);
const PARENT2 = "3".repeat(40);
const MESSAGE = "chore(release): v1.3.0";

const runTool = (file, args, options = {}) => {
  const result = spawnSync(file, args, { encoding: "utf8", ...options });
  assert.equal(result.error, undefined, `spawn ${file} failed: ${result.error?.message ?? ""}`);
  return result;
};

// mintKey - an ephemeral ed25519 signing key per suite run: test crypto
// material is generated at runtime and never committed.
const mintKey = (dir) => {
  mkdirSync(dir, { recursive: true });
  const keyPath = join(dir, "signing-key");
  runTool("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", "laneK4-test", "-f", keyPath]);
  const privateKey = readFileSync(keyPath, "utf8");
  const publicKey = readFileSync(`${keyPath}.pub`, "utf8").trim();
  return { privateKey, publicKey };
};

const writeAllowedSigners = (dir, email, publicKey) => {
  const file = join(dir, "allowed_signers");
  writeFileSync(file, `${email} namespaces="git" ${publicKey}\n`, { mode: 0o600 });
  return file;
};

const verifyDetached = (dir, allowedSigners, email, armored, payloadText) => {
  const sigPath = join(dir, "verify-payload.sig");
  writeFileSync(sigPath, `${armored}\n`);
  // The payload rides stdin: the portable form of `ssh-keygen -Y verify`
  // (the positional file argument is ignored by some OpenSSH builds, which
  // then hash an empty message).
  return runTool("ssh-keygen", ["-Y", "verify", "-f", allowedSigners, "-I", email, "-n", "git", "-s", sigPath], { input: payloadText });
};

describe("buildCommitObjectText (the git commit object format, byte-level)", () => {
  it("serializes tree, parents, author, committer and the message canonically", () => {
    const text = buildCommitObjectText({ tree: TREE, parents: [PARENT, PARENT2], author: IDENTITY, committer: IDENTITY, message: MESSAGE });
    const ident = `${IDENTITY.name} <${IDENTITY.email}> ${EPOCH} +0000`;
    assert.equal(text, `tree ${TREE}\nparent ${PARENT}\nparent ${PARENT2}\nauthor ${ident}\ncommitter ${ident}\n\n${MESSAGE}\n`);
  });

  it("normalizes the message to carry the trailing newline the object format ends with", () => {
    const withNewline = buildCommitObjectText({ tree: TREE, parents: [PARENT], author: IDENTITY, committer: IDENTITY, message: `${MESSAGE}\n` });
    assert.equal(withNewline, `tree ${TREE}\nparent ${PARENT}\nauthor ${IDENTITY.name} <${IDENTITY.email}> ${EPOCH} +0000\ncommitter ${IDENTITY.name} <${IDENTITY.email}> ${EPOCH} +0000\n\n${MESSAGE}\n`);
    assert.equal(withNewline, buildCommitObjectText({ tree: TREE, parents: [PARENT], author: IDENTITY, committer: IDENTITY, message: MESSAGE }));
  });

  it("builds a parent-less root commit and preserves parent order", () => {
    const root = buildCommitObjectText({ tree: TREE, parents: [], author: IDENTITY, committer: IDENTITY, message: MESSAGE });
    assert.match(root, /^tree 1{40}\nauthor /);
    assert.ok(!root.includes("parent"), "a root commit carries no parent line");
    const merged = buildCommitObjectText({ tree: TREE, parents: [PARENT2, PARENT], author: IDENTITY, committer: IDENTITY, message: MESSAGE });
    assert.ok(merged.indexOf(`parent ${PARENT2}`) < merged.indexOf(`parent ${PARENT}`), "parents stay in the given order");
  });

  it("refuses a non-UTC date typed (the canonicalization contract needs +0000)", () => {
    assert.throws(
      () => buildCommitObjectText({ tree: TREE, parents: [PARENT], author: { ...IDENTITY, date: "2026-12-16T05:00:00+05:00" }, committer: IDENTITY, message: MESSAGE }),
      (error) => error instanceof CommitSigningError && error.component === "config" && /\+05:00/.test(error.input),
    );
  });

  it("refuses misshapen inputs typed: tree, parents, identity punctuation, empty message", () => {
    const bad = [
      { label: "tree", overrides: { tree: "not-a-sha" } },
      { label: "tree-short", overrides: { tree: "a".repeat(39) } },
      { label: "parents", overrides: { parents: "not-a-list" } },
      { label: "parent-sha", overrides: { parents: ["b".repeat(41)] } },
      { label: "name-angle", overrides: { author: { ...IDENTITY, name: "bot <extra>" } } },
      { label: "email-newline", overrides: { committer: { ...IDENTITY, email: "a\nb@x" } } },
      { label: "email-no-at", overrides: { author: { ...IDENTITY, email: "no-at-sign" } } },
      { label: "message-empty", overrides: { message: "" } },
      { label: "date-offset", overrides: { committer: { ...IDENTITY, date: "2026-12-16T00:00:00Z" }, author: { ...IDENTITY, date: "2026-12-16T00:00:00-0800" } } },
    ];
    for (const { label, overrides } of bad) {
      assert.throws(
        () => buildCommitObjectText({ tree: TREE, parents: [PARENT], author: IDENTITY, committer: IDENTITY, message: MESSAGE, ...overrides }),
        (error) => error instanceof CommitSigningError && error.component === "config",
        `expected a typed refusal for ${label}`,
      );
    }
  });
});

describe("attachCommitSignatureHeader (the gpgsig header, byte-level)", () => {
  const ARMORED = [
    "-----BEGIN SSH SIGNATURE-----",
    "b3BlbnNzaC1zaWduYXR1cmUtdjEAAAAI",
    "-----END SSH SIGNATURE-----",
  ].join("\n");

  it("puts the first armor line on the gpgsig header line and prefixes the rest with one space", () => {
    const text = buildCommitObjectText({ tree: TREE, parents: [PARENT], author: IDENTITY, committer: IDENTITY, message: MESSAGE });
    const signed = attachCommitSignatureHeader(text, ARMORED);
    const lines = text.trimEnd().split("\n");
    const gpgsigAt = 4; // tree, parent, author, committer
    assert.equal(signed, `${lines.slice(0, gpgsigAt).join("\n")}\ngpgsig -----BEGIN SSH SIGNATURE-----\n b3BlbnNzaC1zaWduYXR1cmUtdjEAAAAI\n -----END SSH SIGNATURE-----\n\n${MESSAGE}\n`);
    assert.ok(!signed.includes(" \n"), "no space-only continuation line (a trailing armor newline must be normalized away)");
    assert.ok(!signed.endsWith(" "), "no trailing whitespace anywhere in the object");
  });

  it("accepts the armored signature with or without its trailing newline", () => {
    const text = buildCommitObjectText({ tree: TREE, parents: [], author: IDENTITY, committer: IDENTITY, message: MESSAGE });
    assert.equal(attachCommitSignatureHeader(text, ARMORED), attachCommitSignatureHeader(text, `${ARMORED}\n`));
    assert.equal(attachCommitSignatureHeader(text, `${ARMORED}\n\n`), attachCommitSignatureHeader(text, ARMORED));
  });
});

describe("signCommitObject (the ssh-keygen edge over an ephemeral key)", () => {
  const dir = scratch("commit-signing-key");
  const { privateKey, publicKey } = mintKey(dir);
  const allowedSigners = writeAllowedSigners(dir, IDENTITY.email, publicKey);
  const objectText = buildCommitObjectText({ tree: TREE, parents: [PARENT], author: IDENTITY, committer: IDENTITY, message: MESSAGE });

  it("signs the object text and the armored signature verifies against the minted key", async () => {
    const { armored } = await signCommitObject({ objectText, privateKey });
    assert.match(armored, /^-----BEGIN SSH SIGNATURE-----\n/);
    assert.match(armored, /\n-----END SSH SIGNATURE-----$/);
    assert.ok(!armored.endsWith("\n"), "the returned armor carries no trailing newline");
    const verified = verifyDetached(scratch("commit-signing-verify"), allowedSigners, IDENTITY.email, armored, objectText);
    assert.equal(verified.status, 0, `ssh-keygen -Y verify refused a known-key signature: ${verified.stderr}`);
  });

  it("a tampered payload fails verification", async () => {
    const { armored } = await signCommitObject({ objectText, privateKey });
    // Every line of the object is bound by the signature: mutate each
    // region in turn and refuse the signature each time.
    const mutations = [
      (text) => text.replace(/^tree 1/, "tree 2"),
      (text) => text.replace(/parent 2{40}/, `parent ${"4".repeat(40)}`),
      (text) => text.replace("author ", "author  "),
      (text) => text.replace("\ncommitter ", "\ncommitter  "),
      (text) => `${text.slice(0, -2)}X\n`,
    ];
    for (const mutate of mutations) {
      const refused = verifyDetached(scratch("commit-signing-tamper"), allowedSigners, IDENTITY.email, armored, mutate(objectText));
      assert.notEqual(refused.status, 0, "a signature over the untampered object must not verify over a mutated payload");
    }
  });

  it("fail-fast typed on a value that is not a private key, before any process spawns", async () => {
    await assert.rejects(
      () => signCommitObject({ objectText, privateKey: "not a key" }),
      (error) => error instanceof CommitSigningError && error.component === "key",
    );
  });

  it("refuses typed when ssh-keygen cannot run, and never echoes the key material into the error", async () => {
    let failure;
    try {
      await signCommitObject({ objectText, privateKey, sshKeygenPath: "definitely-not-ssh-keygen-on-path" });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof CommitSigningError && failure.component === "sign", `expected a typed sign refusal, got: ${failure}`);
    assert.ok(!failure.message.includes(privateKey), "the error must not carry the private key");
  });

  it("refuses typed when ssh-keygen answers but writes no signature file", async () => {
    const succeedsSilently = async () => ({ stdout: "", stderr: "" });
    let failure;
    try {
      await signCommitObject({ objectText, privateKey, execFileImpl: succeedsSilently });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof CommitSigningError && failure.component === "sign", `expected the no-signature-file refusal, got: ${failure}`);
    assert.match(failure.message, /no signature file/);
    assert.ok(!failure.message.includes(privateKey), "the refusal must not carry the private key");
  });

  it("redacts key material an edge error carries in its stderr, including a short key line", async () => {
    const base64Lines = privateKey.split("\n").filter((line) => line !== "" && line.startsWith("-----") === false);
    const lastBase64 = base64Lines[base64Lines.length - 1];
    const leaky = async () => {
      const leak = new Error(`ssh-keygen exploded near: ${lastBase64}`);
      leak.stderr = `bad key: ${privateKey}`;
      throw leak;
    };
    let failure;
    try {
      await signCommitObject({ objectText, privateKey, execFileImpl: leaky });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof CommitSigningError && failure.component === "sign", "a failing edge still refuses typed");
    assert.ok(!failure.message.includes(privateKey), "the typed refusal must not carry the private key");
    assert.ok(!failure.message.includes(lastBase64), "even the shortest key line must be redacted");
    assert.ok(failure.message.includes("(redacted)"), "the redaction is stated, never silent");
    // A CRLF-echoed fragment cannot evade the match either: the error text
    // and the key are normalized on the same terms before matching. The
    // leak rides stderr - the field the edge prefers.
    const crlfKey = privateKey.replace(/\n/g, "\r\n");
    const crlfLeaky = async () => {
      const leak = new Error("ssh-keygen exploded (crlf)");
      leak.stderr = `bad key (crlf): ${crlfKey}`;
      throw leak;
    };
    let crlfFailure;
    try {
      await signCommitObject({ objectText, privateKey, execFileImpl: crlfLeaky });
    } catch (error) {
      crlfFailure = error;
    }
    assert.ok(crlfFailure instanceof CommitSigningError, "the CRLF path refuses typed");
    assert.ok(!crlfFailure.message.includes(crlfKey), "the CRLF-echoed key must not survive into the refusal");
    assert.ok(!crlfFailure.message.includes(privateKey), "the LF form of the key must not survive either");
    assert.ok(crlfFailure.message.includes("(redacted)"), "the CRLF redaction is stated, never silent");
  });

  it("runs ssh-keygen with stdin detached (a passphrase prompt can never hang the release)", async () => {
    let seenStdio = null;
    const spy = async (file, args, options) => {
      seenStdio = options.stdio;
      const error = new Error("boom");
      error.stderr = "";
      throw error;
    };
    await assert.rejects(() => signCommitObject({ objectText, privateKey, execFileImpl: spy }), CommitSigningError);
    assert.ok(Array.isArray(seenStdio) && seenStdio[0] === "ignore", "stdin must be ignore, so a passphrase prompt dies at EOF instead of hanging");
  });

  it("leaves no key-bearing scratch behind, on the success and the failure path", async () => {
    const emptyAt = (root) => {
      let entries = [];
      const walk = (at) => {
        for (const entry of readdirSync(at, { withFileTypes: true })) {
          entries.push(entry.name);
          if (entry.isDirectory()) walk(join(at, entry.name));
        }
      };
      walk(root);
      return entries;
    };
    const watched = scratch("commit-signing-cleanup");
    await signCommitObject({ objectText, privateKey, tempRoot: watched });
    assert.deepEqual(emptyAt(watched), [], "after a successful sign, no scratch (and no key copy) may remain under tempRoot");
    const failing = async () => {
      const error = new Error("boom");
      error.stderr = "";
      throw error;
    };
    await assert.rejects(() => signCommitObject({ objectText, privateKey, execFileImpl: failing, tempRoot: watched }), CommitSigningError);
    assert.deepEqual(emptyAt(watched), [], "after a failed sign, no scratch (and no key copy) may remain under tempRoot");
  });
});

describe("the signed commit object through a real git repository", () => {
  const keyDir = scratch("commit-signing-git");
  const { privateKey, publicKey } = mintKey(keyDir);
  const allowedSigners = writeAllowedSigners(keyDir, IDENTITY.email, publicKey);
  const repo = scratch("commit-signing-repo");
  runTool("git", ["init", "--initial-branch=main", "--quiet", repo]);

  it("round-trips byte-identical through git hash-object and git cat-file, and verifies through git verify-commit", async () => {
    const objectText = buildCommitObjectText({ tree: TREE, parents: [PARENT, PARENT2], author: IDENTITY, committer: IDENTITY, message: MESSAGE });
    const { armored } = await signCommitObject({ objectText, privateKey });
    const signedText = attachCommitSignatureHeader(objectText, armored);
    const sha = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: repo, input: signedText, encoding: "utf8" }).trim();
    assert.match(sha, /^[0-9a-f]{40}$/);
    const roundTripped = execFileSync("git", ["cat-file", "commit", sha], { cwd: repo, encoding: "buffer" });
    assert.ok(roundTripped.equals(Buffer.from(signedText, "utf8")), "git's stored bytes equal the kit-built object byte for byte");
    const verified = runTool("git", ["-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${allowedSigners}`, "verify-commit", "-v", sha], { cwd: repo });
    assert.equal(verified.status, 0, `git verify-commit refused the SSH signature: ${verified.stderr}`);
    const verdict = `${verified.stdout}${verified.stderr}`;
    assert.match(verdict, /Good "git" signature/, "verify-commit -v must report a good git-namespace SSH signature");
  });
});

describe("publishReleaseBranch signing integration (the REST commit POST)", () => {
  const keyDir = scratch("commit-signing-integration");
  const { privateKey, publicKey } = mintKey(keyDir);
  const allowedSigners = writeAllowedSigners(keyDir, IDENTITY.email, publicKey);
  const shaBase = "a".repeat(40);
  const treeOld = "1".repeat(40);
  const shaNew = "c".repeat(40);
  const FILES = [{ path: "package.json", content: '{\n  "version": "1.3.0"\n}\n' }];
  const signing = { name: IDENTITY.name, email: IDENTITY.email, privateKey, date: DATE };

  const fakeApi = (routes, record) => {
    const fetchImpl = async (url, options = {}) => {
      const method = options.method ?? "GET";
      const path = String(url).replace(/^https:\/\/api\.github\.com\/repos\/o\/r/, "").replace(/\?ref=[0-9a-f]+$/, "");
      record.push({ path, method, body: options.body === undefined ? undefined : JSON.parse(options.body) });
      const match = routes.find(([routeMethod, pattern]) => routeMethod === method && new RegExp(pattern).test(path));
      if (match === undefined) throw new Error(`fakeApi: no route for ${method} ${path}`);
      const answer = match[2];
      return typeof answer === "function" ? answer(record) : answer();
    };
    return { fetchImpl, record };
  };
  const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });
  const notFound = () => ({ ok: false, status: 404, json: async () => ({ message: "Not Found" }) });

  it("with signing on, the commit POST carries author, committer and a signature that verifies over exactly the posted fields", async () => {
    const record = [];
    const { fetchImpl } = fakeApi(
      [
        ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
        ["GET", `/contents/package\\.json`, notFound],
        ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
        ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
        ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
        ["POST", `/git/commits$`, ok({ sha: shaNew, verification: { verified: true, reason: "valid" } })],
        ["POST", `/git/refs$`, ok({ ref: "refs/heads/release/v1.3.0" })],
      ],
      record,
    );
    const result = await publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "chore(release): v1.3.0", files: FILES, token: "t", fetchImpl, signing });
    assert.equal(result.action, "created");
    const commitCall = record.find((call) => call.method === "POST" && call.path === "/git/commits");
    assert.ok(commitCall, "the commit POST must happen");
    const body = commitCall.body;
    assert.deepEqual(Object.keys(body).sort(), ["author", "committer", "message", "parents", "signature", "tree"]);
    assert.deepEqual(body.author, { name: IDENTITY.name, email: IDENTITY.email, date: DATE });
    assert.deepEqual(body.committer, { name: IDENTITY.name, email: IDENTITY.email, date: DATE });
    assert.ok(body.message.endsWith("\n"), "the posted message carries the trailing newline the object format ends with");
    assert.ok(!body.signature.endsWith("\n"), "the posted signature carries no trailing newline");
    // The full-chain self-consistency proof: rebuild the object text from
    // ONLY the posted fields and verify the posted signature against the
    // minted key - the bytes GitHub reconstructs server-side.
    const reconstructed = buildCommitObjectText({ tree: body.tree, parents: body.parents, author: body.author, committer: body.committer, message: body.message });
    const verified = verifyDetached(scratch("commit-signing-chain"), allowedSigners, IDENTITY.email, body.signature, reconstructed);
    assert.equal(verified.status, 0, `the posted signature must verify over the posted fields: ${verified.stderr}`);
  });

  it("with signing on but the key missing, the refusal is typed and fires before any API call", async () => {
    const record = [];
    const { fetchImpl } = fakeApi([["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound]], record);
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: MESSAGE, files: FILES, token: "t", fetchImpl, signing: { ...signing, privateKey: undefined } }),
      (error) => error instanceof CommitSigningError && error.component === "config",
    );
    assert.equal(record.length, 0, "a misconfigured signing mode must not touch the API");
  });

  it("with signing on, an unverified commit is the typed signature refusal BEFORE the branch ref is written", async () => {
    const record = [];
    const { fetchImpl } = fakeApi(
      [
        ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
        ["GET", `/contents/package\\.json`, notFound],
        ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
        ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
        ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
        ["POST", `/git/commits$`, ok({ sha: shaNew, verification: { verified: false, reason: "unsigned" } })],
      ],
      record,
    );
    let failure;
    try {
      await publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "chore(release): v1.3.0", files: FILES, token: "t", fetchImpl, signing });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof ReleaseBranchError && failure.component === "signature", `expected the typed signature refusal, got: ${failure}`);
    assert.match(failure.message, /reason="unsigned"/, "the refusal echoes GitHub's safe verification reason");
    assert.ok(record.some((call) => call.method === "POST" && call.path === "/git/commits"), "the commit POST happened");
    assert.ok(record.every((call) => call.path !== "/git/refs" && !/\/git\/refs\/heads\//.test(call.path)), "no branch ref may point at the unverified commit");
    const offRecord = [];
    // The OFF pipeline answers the same response shape and never gates on it.
    const { fetchImpl: offFetchImpl } = fakeApi(
      [
        ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
        ["GET", `/contents/package\\.json`, notFound],
        ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
        ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
        ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
        ["POST", `/git/commits$`, ok({ sha: shaNew, verification: { verified: false, reason: "unsigned" } })],
        ["POST", `/git/refs$`, ok({ ref: "refs/heads/release/v1.3.0" })],
      ],
      offRecord,
    );
    const off = await publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "chore(release): v1.3.0", files: FILES, token: "t", fetchImpl: offFetchImpl });
    assert.equal(off.action, "created", "the unsigned pipeline never reads the verification field");
  });

  it("with signing on, a response without a verification verdict is the typed signature refusal", async () => {
    const { fetchImpl } = fakeApi(
      [
        ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
        ["GET", `/contents/package\\.json`, notFound],
        ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
        ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
        ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
        ["POST", `/git/commits$`, ok({ sha: shaNew })],
      ],
      [],
    );
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "chore(release): v1.3.0", files: FILES, token: "t", fetchImpl, signing }),
      (error) => error instanceof ReleaseBranchError && error.component === "signature" && /no verification verdict/.test(error.message),
      "a missing verdict refuses closed",
    );
  });

  it("with signing off (the default), the commit POST body is byte-identical to the unsigned pipeline", async () => {
    const record = [];
    const { fetchImpl } = fakeApi(
      [
        ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
        ["GET", `/contents/package\\.json`, notFound],
        ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
        ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
        ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
        ["POST", `/git/commits$`, ok({ sha: shaNew })],
        ["POST", `/git/refs$`, ok({ ref: "refs/heads/release/v1.3.0" })],
      ],
      record,
    );
    await publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "chore(release): v1.3.0", files: FILES, token: "t", fetchImpl });
    const commitCall = record.find((call) => call.method === "POST" && call.path === "/git/commits");
    assert.deepEqual(commitCall.body, { message: "chore(release): v1.3.0", tree: "8".repeat(40), parents: [shaBase] }, "no author, no committer, no signature - the unsigned shape, exactly");
  });
});

describe("signingFromEnv (the opt-in flag)", () => {
  const keyDir = scratch("commit-signing-env");
  const { privateKey } = mintKey(keyDir);
  const env = (over = {}) => ({ RELEASE_COMMIT_SIGNING: undefined, RELEASE_SSH_SIGNING_KEY: undefined, RELEASE_SIGNING_NAME: undefined, RELEASE_SIGNING_EMAIL: undefined, ...over });

  it("is off when the flag is unset, empty, or an explicit 0/false", () => {
    assert.equal(signingFromEnv(env(), "2026-12-16"), null);
    assert.equal(signingFromEnv(env({ RELEASE_COMMIT_SIGNING: "" }), "2026-12-16"), null);
    assert.equal(signingFromEnv(env({ RELEASE_COMMIT_SIGNING: "0" }), "2026-12-16"), null);
    assert.equal(signingFromEnv(env({ RELEASE_COMMIT_SIGNING: "false" }), "2026-12-16"), null);
  });

  it("is on only for 1/true, and returns the validated config", () => {
    const on = signingFromEnv(env({ RELEASE_COMMIT_SIGNING: "1", RELEASE_SSH_SIGNING_KEY: privateKey, RELEASE_SIGNING_NAME: IDENTITY.name, RELEASE_SIGNING_EMAIL: IDENTITY.email }), "2026-12-16");
    assert.deepEqual(on, { name: IDENTITY.name, email: IDENTITY.email, privateKey, date: `${"2026-12-16"}T00:00:00Z` });
    assert.deepEqual(signingFromEnv(env({ RELEASE_COMMIT_SIGNING: "TRUE", RELEASE_SSH_SIGNING_KEY: privateKey, RELEASE_SIGNING_NAME: IDENTITY.name, RELEASE_SIGNING_EMAIL: IDENTITY.email }), "2026-12-16"), on);
  });

  it("refuses an unknown flag value typed (a misconfiguration is never silently off)", () => {
    assert.throws(() => signingFromEnv(env({ RELEASE_COMMIT_SIGNING: "yes" }), "2026-12-16"), (error) => error instanceof CommitSigningError && error.component === "config");
  });

  it("refuses an on-flag with a missing piece, naming the missing environment", () => {
    for (const missing of ["RELEASE_SSH_SIGNING_KEY", "RELEASE_SIGNING_NAME", "RELEASE_SIGNING_EMAIL"]) {
      const over = { RELEASE_COMMIT_SIGNING: "1", RELEASE_SSH_SIGNING_KEY: privateKey, RELEASE_SIGNING_NAME: IDENTITY.name, RELEASE_SIGNING_EMAIL: IDENTITY.email };
      delete over[missing];
      assert.throws(() => signingFromEnv(env(over), "2026-12-16"), (error) => error instanceof CommitSigningError && error.component === "config" && error.message.includes(missing), `expected a refusal naming ${missing}`);
    }
  });

  it("refuses a date argument that is not YYYY-MM-DD", () => {
    assert.throws(
      () => signingFromEnv(env({ RELEASE_COMMIT_SIGNING: "1", RELEASE_SSH_SIGNING_KEY: privateKey, RELEASE_SIGNING_NAME: IDENTITY.name, RELEASE_SIGNING_EMAIL: IDENTITY.email }), "not-a-date"),
      (error) => error instanceof CommitSigningError && error.component === "config",
    );
  });

  it("never echoes the private key into a refusal", () => {
    let failure;
    try {
      signingFromEnv(env({ RELEASE_COMMIT_SIGNING: "1", RELEASE_SSH_SIGNING_KEY: privateKey }), "2026-12-16");
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof CommitSigningError);
    assert.ok(!failure.message.includes(privateKey), "the refusal must not carry the private key");
  });
});

describe("the release-pr CLI wiring (env flag into the orchestrator)", () => {
  it("refuses typed when the flag is on but the key is missing, before any network call", async () => {
    const ambient = { ...process.env };
    const realStderrWrite = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    try {
      process.env.RELEASE_COMMIT_SIGNING = "1";
      delete process.env.RELEASE_SSH_SIGNING_KEY;
      delete process.env.RELEASE_SIGNING_NAME;
      delete process.env.RELEASE_SIGNING_EMAIL;
      const result = await runCli(["--repo", "o/r", "--title", "feat: add export command", "--tag-prefix", "v", "--date", "2026-12-16", "--base-branch", "main"], {
        token: "t",
        fetchImpl: async () => {
          throw new Error("no network may fire before the signing check");
        },
      });
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /commit-signing config: /);
      assert.match(captured, /commit-signing config: /, "the typed refusal reaches the process stderr exactly once");
      assert.equal((captured.match(/commit-signing config: /g) ?? []).length, 1);
    } finally {
      process.stderr.write = realStderrWrite;
      process.env.RELEASE_COMMIT_SIGNING = ambient.RELEASE_COMMIT_SIGNING;
      process.env.RELEASE_SSH_SIGNING_KEY = ambient.RELEASE_SSH_SIGNING_KEY;
      process.env.RELEASE_SIGNING_NAME = ambient.RELEASE_SIGNING_NAME;
      process.env.RELEASE_SIGNING_EMAIL = ambient.RELEASE_SIGNING_EMAIL;
    }
  });
});
