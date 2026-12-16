// Behavior of scripts/release/secret-probe.mjs: the post-write secret probe.
// After a kit-driven secret write, the probe asserts the STORED value's shape
// (char classes, length bounds, always-on refusals) so a mis-stored secret
// fails loud at write time, not at release time. The value itself never
// appears in any refusal, summary, or stdout: the evidence is masked counts.
// No network in tests: the probe is a pure shape check over an injected value.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SecretProbeError, probeSecretShape, runCli } from "../scripts/release/secret-probe.mjs";

// Secret-shaped material is generated at runtime (the house rule: no
// secret-shaped literal in code, real, test, or synthetic).
const digitsOf = (length) => {
  let value = "";
  for (let i = 0; i < length; i += 1) value += String(Math.floor(Math.random() * 10));
  return value;
};

describe("probeSecretShape (the pure shape check)", () => {
  it("accepts a value meeting the declared shape and answers a masked summary", () => {
    const value = digitsOf(11);
    const result = probeSecretShape({ name: "GH_APP_ID", value, minLength: 6, require: ["digits"] });
    assert.equal(result.ok, true);
    assert.ok(!result.summary.includes(value), "the summary must never carry the value");
    assert.match(result.summary, /GH_APP_ID/);
    assert.match(result.summary, /length=11/);
    assert.match(result.summary, /digits=11/);
  });

  it("applies no length bound and no class when none is declared", () => {
    const value = `x${Math.floor(Math.random() * 1000)}`;
    assert.equal(probeSecretShape({ name: "SECRET", value }).ok, true);
  });

  it("honors maxLength", () => {
    const value = digitsOf(9);
    assert.throws(() => probeSecretShape({ name: "SECRET", value, maxLength: 8 }), (error) => {
      assert.ok(error instanceof SecretProbeError);
      assert.match(error.message, /^secret-probe shape: /);
      assert.ok(!error.message.includes(value));
      return true;
    });
  });

  it("honors a min length equal to the value's length (the boundary)", () => {
    const value = digitsOf(6);
    assert.equal(probeSecretShape({ name: "SECRET", value, minLength: 6 }).ok, true);
  });

  it("honors a max length equal to the value's length (the boundary)", () => {
    const value = digitsOf(6);
    assert.equal(probeSecretShape({ name: "SECRET", value, maxLength: 6 }).ok, true);
  });

  it("requires each declared char class: digits, lowercase, uppercase", () => {
    assert.throws(() => probeSecretShape({ name: "SECRET", value: "abcdef", require: ["digits"] }), /secret-probe shape: /);
    assert.throws(() => probeSecretShape({ name: "SECRET", value: "12345", require: ["lowercase"] }), /secret-probe shape: /);
    assert.throws(() => probeSecretShape({ name: "SECRET", value: "a1234", require: ["uppercase"] }), /secret-probe shape: /);
    assert.equal(probeSecretShape({ name: "SECRET", value: "aB1", require: ["digits", "lowercase", "uppercase"] }).ok, true);
  });

  it("requires the hex class as a whole-value shape (every char a hex digit)", () => {
    assert.equal(probeSecretShape({ name: "SECRET", value: "0123456789abcdef", require: ["hex"] }).ok, true);
    assert.equal(probeSecretShape({ name: "SECRET", value: "DEADBEEF", require: ["hex"] }).ok, true);
    assert.throws(() => probeSecretShape({ name: "SECRET", value: "deadbeefg", require: ["hex"] }), /secret-probe shape: /);
  });

  it("refuses an unknown char class, typed", () => {
    assert.throws(() => probeSecretShape({ name: "SECRET", value: "x1", require: ["binary"] }), (error) => {
      assert.ok(error instanceof SecretProbeError);
      assert.match(error.message, /^secret-probe class: /);
      return true;
    });
  });

  it("refuses an empty name or a non-string name, typed", () => {
    assert.throws(() => probeSecretShape({ name: "", value: "x" }), /secret-probe name: /);
    assert.throws(() => probeSecretShape({ name: undefined, value: "x" }), /secret-probe name: /);
  });

  const alwaysBad = [
    ["the empty value", ""],
    ["a non-string value", 16543210],
    ["the literal one-character dash (the incident value)", "-"],
    ["a leading space", " 1654321"],
    ["a trailing space", "1654321 "],
    ["a newline", "1654\n321"],
    ["a control character", "1654\t321"],
  ];
  for (const [name, value] of alwaysBad) {
    it(`refuses ${name}, typed, without echoing the value`, () => {
      assert.throws(() => probeSecretShape({ name: "GH_APP_ID", value }), (error) => {
        assert.ok(error instanceof SecretProbeError, `expected SecretProbeError, got ${error.constructor.name}`);
        assert.match(error.message, /^secret-probe shape: /);
        if (String(value).length >= 3) {
          assert.ok(!error.message.includes(String(value)), "the refusal must never carry the value");
        }
        assert.match(error.message, /--body "value"/, "the remediation names the working secret-set form");
        return true;
      });
    });
  }

  it("carries masked evidence (length and class counts) in a refusal", () => {
    try {
      probeSecretShape({ name: "GH_APP_ID", value: "-", require: ["digits"] });
      assert.fail("the dash must fail");
    } catch (error) {
      assert.match(error.message, /length=1/);
      assert.match(error.message, /digits=0/);
      assert.ok(!error.message.includes("remediation=export"), "the probe remediation re-sets the secret, it never names a token env");
    }
  });
});

describe("the secret-probe CLI (runCli)", () => {
  const base = ["probe", "--name", "GH_APP_ID"];

  it("requires the probe subcommand, typed, and lists it on another word", async () => {
    for (const argv of [[], ["bogus"]]) {
      const result = await runCli(argv, { env: { SECRET_PROBE_VALUE: "1654321" } });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /secret-probe input: /);
      assert.match(result.stderr, /probe/);
    }
  });

  it("refuses an absent value environment with the exact binding fix, before any probe fires", async () => {
    const result = await runCli([...base], { env: {} });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /secret-probe env: /);
    assert.match(result.stderr, /SECRET_PROBE_VALUE/);
    assert.match(result.stderr, /env: mapping/);
  });

  it("reads the value from the declared --env-var, defaulting to SECRET_PROBE_VALUE", async () => {
    const ok = await runCli([...base], { env: { SECRET_PROBE_VALUE: "1654321" } });
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /shape ok/);
    const other = await runCli([...base, "--env-var", "APP_ID"], { env: { APP_ID: "1654321" } });
    assert.equal(other.code, 0);
    const absent = await runCli([...base, "--env-var", "APP_ID"], { env: { SECRET_PROBE_VALUE: "1654321" } });
    assert.equal(absent.code, 1);
    assert.match(absent.stderr, /APP_ID/);
  });

  it("passes --min-length and --require through to the shape check", async () => {
    const tooShort = await runCli([...base, "--min-length", "10"], { env: { SECRET_PROBE_VALUE: "1654321" } });
    assert.equal(tooShort.code, 1);
    assert.match(tooShort.stderr, /secret-probe shape: /);
    const missingClass = await runCli([...base, "--require", "digits,lowercase"], { env: { SECRET_PROBE_VALUE: "1654321" } });
    assert.equal(missingClass.code, 1);
    const ok = await runCli([...base, "--require", "digits"], { env: { SECRET_PROBE_VALUE: "1654321" } });
    assert.equal(ok.code, 0);
  });

  it("fails on a shape violation with exit 1 and a masked stderr line", async () => {
    // letters only, generated at runtime: with digits required, a letter-only
    // value fails the class, and a multi-character value can pin the masking.
    const value = [..."vwxyz"].sort(() => Math.random() - 0.5).join("");
    const result = await runCli([...base, "--require", "digits"], { env: { SECRET_PROBE_VALUE: value } });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /secret-probe shape: /);
    assert.ok(!result.stderr.includes(value), "the refusal must never carry the value");
  });

  it("never takes the value from argv: the value flag does not exist", async () => {
    const result = await runCli([...base, "--value", "1654321"], { env: { SECRET_PROBE_VALUE: "1654321" } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /secret-probe input: /);
    assert.match(result.stderr, /never an argv/);
  });
});
