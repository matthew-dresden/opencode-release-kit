// The CODEOWNERS pattern simulation of scripts/workflow-policy.mjs
// (compileCodeownersPattern): gitignore-style matching as GitHub documents it,
// asserted pattern by pattern against concrete paths, plus the syntax it
// refuses to simulate.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compileCodeownersPattern } from "../scripts/workflow-policy.mjs";

// Asserts that `pattern` matches every path in `yes` and none in `no`.
function assertMatches(pattern, yes, no = []) {
  const compiled = compileCodeownersPattern(pattern);
  assert.equal(compiled.unsupported, undefined, `${pattern} is supported: ${compiled.unsupported}`);
  for (const file of yes) assert.equal(compiled.matches(file), true, `${pattern} must match ${file}`);
  for (const file of no) assert.equal(compiled.matches(file), false, `${pattern} must not match ${file}`);
}

describe("compileCodeownersPattern: a pattern without a slash (other than a trailing one) matches at any depth", () => {
  it("a bare file name", () => {
    assertMatches("ci.yml", ["ci.yml", ".github/workflows/ci.yml", "a/b/c/ci.yml"], ["ci.yml.bak", "xci.yml", "ci.yaml"]);
  });

  it("a bare name owns everything below a directory of that name (ancestor matching)", () => {
    assertMatches("workflows", ["workflows", "workflows/ci.yml", ".github/workflows/ci.yml", "a/workflows/b/c.yml"], ["workflowsx/a", "xworkflows/a", ".github/workflow/ci.yml"]);
  });

  it("a trailing slash means a directory: everything inside it, never a file of that name", () => {
    assertMatches("workflows/", ["workflows/ci.yml", ".github/workflows/ci.yml", "a/workflows/b/c.yml"], ["workflows", ".github/workflows", "workflowsx/a"]);
  });

  it("a glob name matches at any depth, but only paths themselves (its last segment has a glob)", () => {
    assertMatches("*.mjs", ["a.mjs", "scripts/a.mjs", "a/b/c.mjs"], ["a.mjsx", "a.mjs/b", "scripts/a.mjs/b", "a.js"]);
  });

  it("a bare name with a trailing slash and a glob owns the directories it matches", () => {
    assertMatches("work*/", ["workflows/a", "x/workdir/y/z"], ["workflows", "work"]);
  });
});

describe("compileCodeownersPattern: a slash at the start or in the middle anchors the pattern to the repository root", () => {
  it("a leading slash is only the anchor", () => {
    assertMatches("/ci.yml", ["ci.yml"], [".github/workflows/ci.yml", "a/ci.yml"]);
    assertMatches("ci.yml", ["ci.yml"]);
  });

  it("a slash in the middle anchors without a leading slash", () => {
    assertMatches("docs/x.md", ["docs/x.md"], ["a/docs/x.md", "docs/x.md.bak", "docs/a/x.md"]);
    assertMatches("/docs/x.md", ["docs/x.md"], ["a/docs/x.md"]);
  });

  it("a directory without a trailing slash owns everything below it (the last segment has no glob)", () => {
    assertMatches("/scripts", ["scripts", "scripts/a", "scripts/a/b/c.mjs"], ["scripts-extra/a", "a/scripts/b", "script/a"]);
    assertMatches("scripts/a", ["scripts/a", "scripts/a/b"], ["scripts/ab", "x/scripts/a"]);
  });

  it("a trailing slash on an anchored directory owns everything below it, never the entry itself", () => {
    assertMatches("/scripts/", ["scripts/a", "scripts/a/b.mjs"], ["scripts", "scripts-extra/a", "a/scripts/b"]);
    assertMatches("/.github/workflows/", [".github/workflows/ci.yml"], [".github/workflows", ".github/probe", "workflows/ci.yml"]);
  });

  it("a name prefix that is not a path ancestor does not match", () => {
    assertMatches("/in", ["in", "in/x"], ["infra/x", "infra", "inx"]);
    assertMatches("/scripts/workflow-policy.m", ["scripts/workflow-policy.m"], ["scripts/workflow-policy.mjs"]);
  });
});

describe("compileCodeownersPattern: wildcards", () => {
  it("* matches any run of characters except a slash", () => {
    assertMatches("/a*b/c", ["axxb/c", "ab/c", "a-b/c"], ["a/x/b/c", "axb/d", "axb"]);
    assertMatches("/docs/*.md", ["docs/a.md", "docs/.md"], ["docs/a/b.md", "docs/a.mdx", "x/docs/a.md"]);
  });

  it("/dir/* owns direct children only: the last segment has a glob, so descendants are not matched", () => {
    assertMatches("/docs/*", ["docs/a.md", "docs/dir"], ["docs", "docs/a/b.md", "docs/a/b/c.md"]);
  });

  it("? matches exactly one character except a slash", () => {
    assertMatches("/a?c", ["abc", "a-c"], ["ac", "abbc", "a/c"]);
    assertMatches("/a?/z", ["ab/z"], ["a/z", "abc/z"]);
  });

  it("** embedded in a name behaves like *", () => {
    assertMatches("/a**b", ["axb", "ab", "axxb"], ["ax/b", "a/b"]);
    assertMatches("/docs/a**.md", ["docs/ab.md"], ["docs/a/b.md"]);
  });
});

describe("compileCodeownersPattern: ** as a whole segment", () => {
  it("a leading **/ matches in any directory, including none", () => {
    assertMatches("**/x.md", ["x.md", "a/x.md", "a/b/x.md", "a/x.md/b"], ["x.mdx", "a/x.mdx"]);
    assertMatches("**/logs", ["logs", "a/logs", "a/logs/b", "a/b/logs/c/d"], ["a/logsx/b"]);
  });

  it("an inner /**/ matches zero or more directories", () => {
    assertMatches("/a/**/z", ["a/z", "a/b/z", "a/b/c/z", "a/b/z/q"], ["b/a/z", "a/zz", "az"]);
    assertMatches("/a/**/z.md", ["a/z.md", "a/b/c/z.md"], ["a/b/z.mdx", "x/a/z.md"]);
  });

  it("a trailing /** matches everything inside, not the directory itself", () => {
    assertMatches("/a/**", ["a/b", "a/b/c", "a/b/c/d.md"], ["a", "b/a/c", "ab/c"]);
    assertMatches("a/**", ["a/b", "a/b/c"], ["a", "x/a/b"]);
  });

  it("an unanchored ** after a name is anchored by the slash that precedes it", () => {
    assertMatches("docs/**", ["docs/a", "docs/a/b"], ["x/docs/a", "docs"]);
  });
});

describe("compileCodeownersPattern: catch-alls are evaluated by the rules, not special-cased", () => {
  for (const pattern of ["*", "**", "/**"]) {
    it(`${pattern} matches every path`, () => {
      assertMatches(pattern, ["package.json", "scripts/workflow-policy.mjs", ".github/workflows/ci.yml", "a/b/c/d.e"]);
    });
  }

  it("/* matches top-level entries only", () => {
    assertMatches("/*", ["package.json", "scripts", "README.md"], ["scripts/workflow-policy.mjs", ".github/workflows/ci.yml", "a/b"]);
  });
});

describe("compileCodeownersPattern: details", () => {
  it("is case-sensitive", () => {
    assertMatches("/Scripts/a", ["Scripts/a"], ["scripts/a"]);
    assertMatches("CI.yml", ["CI.yml", "a/CI.yml"], ["ci.yml"]);
  });

  it("treats regular-expression characters in a name literally", () => {
    assertMatches("/a.b+c(d)", ["a.b+c(d)"], ["axb+c(d)", "a.bbc(d)", "a.b+cd"]);
    assertMatches("/a|b", ["a|b"], ["a", "b"]);
  });

  it("a leading backslash-hash is a literal # in the file name", () => {
    assertMatches("\\#x", ["#x", "a/#x"], ["x", "\\#x", "a/\\#x"]);
  });
});

describe("compileCodeownersPattern: syntax GitHub does not evaluate is refused, not guessed", () => {
  const refused = [
    ["a character class", "/scripts/workflow-polic[y].mjs"],
    ["a character class with a range", "/scripts/[a-z]*.mjs"],
    ["a lone [", "/scripts/a[b"],
    ["a leading ! negation", "!/scripts/x"],
    ["a negated bare name", "!ci.yml"],
    ["a backslash escape of a character other than a leading #", "/scripts/\\x"],
    ["an escaped star", "/scripts/\\*"],
    ["a backslash after the leading escaped #", "\\#x\\y"],
    ["a backslash path separator", "scripts\\x"],
    ["no path segment at all", "/"],
    ["no path segment at all, repeated slashes", "//"],
  ];
  for (const [name, pattern] of refused) {
    it(`refuses ${name} (${JSON.stringify(pattern)}) with a reason and no matcher`, () => {
      const compiled = compileCodeownersPattern(pattern);
      assert.equal(typeof compiled.unsupported, "string");
      assert.ok(compiled.unsupported.length > 0);
      assert.equal(compiled.matches, undefined);
    });
  }

  it("names the unsupported syntax in the reason", () => {
    assert.match(compileCodeownersPattern("/a[b]").unsupported, /character class/);
    assert.match(compileCodeownersPattern("!/a").unsupported, /negation/);
    assert.match(compileCodeownersPattern("/a\\b").unsupported, /backslash/);
  });
});
