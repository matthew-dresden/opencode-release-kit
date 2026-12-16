// Behavior of scripts/release/staging-cleanup.mjs: the staging-ref cleanup
// path. The cleanup deletes a ref under refs/staging/** through the REST API
// and rides the GH_TOKEN environment UNCONDITIONALLY: when the token is truly
// absent, --execute refuses typed with the exact env fix and never fires a
// call and never silently skips (the 2026-12-16 production defect: the
// cleanup path failed on a missing GH_TOKEN while every other path had one).
// No network in tests: the fetch implementation is an injected seam.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { StagingCleanupError, deleteStagingRef, parseStagingRef, runCli } from "../scripts/release/staging-cleanup.mjs";

const noFetch = async () => {
  throw new Error("no call may fire behind the preflight");
};

describe("parseStagingRef (the grammar of a deletable ref)", () => {
  const parsedOf = (ref) => parseStagingRef(ref).ref;

  it("accepts staging/<name> and the full refs/staging/<name> form, normalized to refs/staging/<name>", () => {
    assert.equal(parsedOf("staging/release-kit"), "refs/staging/release-kit");
    assert.equal(parsedOf("refs/staging/release-kit"), "refs/staging/release-kit");
  });

  it("accepts multi-segment names", () => {
    assert.equal(parsedOf("staging/a/b-1.c"), "refs/staging/a/b-1.c");
  });

  const bad = [
    ["a branch", "main"],
    ["a heads ref", "refs/heads/main"],
    ["a tag ref", "refs/tags/v1.0.0"],
    ["the bare staging prefix", "staging"],
    ["the bare refs/staging prefix", "refs/staging"],
    ["a trailing slash", "staging/x/"],
    ["a leading slash", "/staging/x"],
    ["an empty segment", "staging//x"],
    ["a dot-dot segment", "staging/../x"],
    ["a dot segment", "staging/."],
    ["a name starting with a dot", "staging/.hidden"],
    ["a name with a space", "staging/a b"],
    ["a foreign prefix", "stagingx/y"],
    ["an empty string", ""],
    ["a non-string", 16543210],
  ];
  for (const [name, ref] of bad) {
    it(`refuses ${name}, typed`, () => {
      assert.throws(() => parseStagingRef(ref), (error) => {
        assert.ok(error instanceof StagingCleanupError);
        assert.match(error.message, /^staging-cleanup ref-parse: /);
        assert.ok(error.message.includes("refs/staging/"), "the remediation names the only deletable namespace");
        return true;
      });
    });
  }
});

describe("deleteStagingRef (the API executor)", () => {
  it("deletes the ref with a DELETE call and answers action deleted", async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      return { status: 204, ok: true, json: async () => { throw new Error("a 204 carries no body"); } };
    };
    const result = await deleteStagingRef({ repo: "o/r", ref: "staging/x", token: "token-value", fetchImpl });
    assert.deepEqual(result, { action: "deleted", ref: "refs/staging/x" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.github.com/repos/o/r/git/refs/refs/staging/x");
    assert.equal(calls[0].options.method, "DELETE");
  });

  it("answers action absent on a 404 (an idempotent re-run noop, like the release creator's)", async () => {
    const fetchImpl = async () => ({ status: 404, ok: false, json: async () => ({ message: "Not Found" }) });
    const result = await deleteStagingRef({ repo: "o/r", ref: "staging/gone", token: "token-value", fetchImpl });
    assert.deepEqual(result, { action: "absent", ref: "refs/staging/gone" });
  });

  it("refuses a non-204 failure status, typed, echoing only the API path", async () => {
    const fetchImpl = async () => ({ status: 422, ok: false, json: async () => ({ message: "Unprocessable Entity" }) });
    await assert.rejects(
      deleteStagingRef({ repo: "o/r", ref: "staging/x", token: "token-value", fetchImpl }),
      (error) => {
        assert.ok(error instanceof StagingCleanupError);
        assert.match(error.message, /^staging-cleanup api: .*422/);
        assert.ok(error.message.includes("/repos/o/r/git/refs/refs/staging/x"));
        return true;
      },
    );
  });

  it("refuses a non-function fetch implementation, typed", async () => {
    await assert.rejects(
      deleteStagingRef({ repo: "o/r", ref: "staging/x", token: "token-value", fetchImpl: null }),
      /staging-cleanup api: no fetch implementation is available/,
    );
  });

  it("refuses an empty or non-string token at the core, typed", async () => {
    for (const token of [undefined, "", 16543210]) {
      await assert.rejects(
        deleteStagingRef({ repo: "o/r", ref: "staging/x", token, fetchImpl: noFetch }),
        (error) => {
          assert.ok(error instanceof StagingCleanupError);
          assert.match(error.message, /^staging-cleanup token: /);
          return true;
        },
      );
    }
  });

  it("refuses a ref outside refs/staging/** before any call fires", async () => {
    let called = false;
    const fetchImpl = async () => { called = true; return { status: 204, ok: true, json: async () => ({}) }; };
    await assert.rejects(deleteStagingRef({ repo: "o/r", ref: "refs/heads/main", token: "token-value", fetchImpl }), /staging-cleanup ref-parse: /);
    assert.equal(called, false, "a non-staging ref must never reach the API");
  });
});

describe("the staging-cleanup CLI (runCli)", () => {
  const base = ["--repo", "o/r", "--ref", "staging/release-kit"];

  it("refuses missing required arguments, typed", async () => {
    const result = await runCli(["--repo", "o/r"], { env: { GH_TOKEN: "token-value" }, fetchImpl: noFetch });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /staging-cleanup input: /);
    assert.match(result.stderr, /--ref/);
  });

  it("refuses a ref outside refs/staging/** even on a dry run", async () => {
    const result = await runCli(["--repo", "o/r", "--ref", "refs/heads/main"], { env: {}, fetchImpl: noFetch });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /staging-cleanup ref-parse: /);
  });

  it("dry-runs without a token and without any API call, saying what --execute would do", async () => {
    const result = await runCli(base, { env: {}, fetchImpl: noFetch });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /would delete refs\/staging\/release-kit/);
    assert.match(result.stdout, /--execute/);
    assert.match(result.stdout, /dry run/);
  });

  it("on --execute with GH_TOKEN truly absent: typed refusal with the exact env fix, exit 1, no call, never a silent skip", async () => {
    for (const env of [{}, { GH_TOKEN: "" }]) {
      const result = await runCli([...base, "--execute"], { env, fetchImpl: noFetch });
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /staging-cleanup token: /);
      assert.match(result.stderr, /the GH_TOKEN environment is empty/);
      assert.match(result.stderr, /export GH_TOKEN/);
      assert.match(result.stderr, /contents read\/write/);
    }
  });

  it("on --execute with GH_TOKEN set: deletes and reports one line", async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      return { status: 204, ok: true, json: async () => { throw new Error("no body"); } };
    };
    const result = await runCli([...base, "--execute"], { env: { GH_TOKEN: "token-value" }, fetchImpl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /deleted refs\/staging\/release-kit/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.headers.Authorization, "Bearer token-value");
  });

  it("on --execute of an already-absent ref: idempotent absent noop with exit 0", async () => {
    const fetchImpl = async () => ({ status: 404, ok: false, json: async () => ({ message: "Not Found" }) });
    const result = await runCli([...base, "--execute"], { env: { GH_TOKEN: "token-value" }, fetchImpl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /absent refs\/staging\/release-kit/);
  });

  it("writes a GITHUB_OUTPUT-style file through --output (deleted=true|false)", async () => {
    const written = [];
    const writer = (file, text) => written.push([file, text]);
    const deleted = await runCli([...base, "--execute", "--output", "out.env"], {
      env: { GH_TOKEN: "token-value" },
      fetchImpl: async () => ({ status: 204, ok: true, json: async () => { throw new Error("no body"); } }),
      writeOutputFile: writer,
    });
    assert.equal(deleted.code, 0);
    assert.deepEqual(written, [["out.env", "deleted=true\n"]]);
    const absent = await runCli([...base, "--execute", "--output", "out.env"], {
      env: { GH_TOKEN: "token-value" },
      fetchImpl: async () => ({ status: 404, ok: false, json: async () => ({ message: "Not Found" }) }),
      writeOutputFile: writer,
    });
    assert.equal(absent.code, 0);
    assert.deepEqual(written[1], ["out.env", "deleted=false\n"]);
  });
});
