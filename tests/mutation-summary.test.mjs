// The mutation summary module's behavior tests (AzDO #2963 phase 1): the
// score math, the survivor enumeration and its cap, the cell escaping, the
// typed refusals, and the CLI's append-mode summary write. Every assertion
// here guards load-bearing workflow logic the workflow file delegates to
// this module - corrupting any of it must fail this suite, not just the
// job summary it renders.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { describe, it } from "node:test"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildMutationSummary, escapeCell, MutationSummaryRefusal, SURVIVOR_CAP } from "../scripts/mutation/mutation-summary.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const cliPath = join(repoRoot, "scripts", "mutation", "mutation-summary.mjs")

// The real zai spike aggregate (macOS arm64, StrykerJS 10.1.1, concurrency 3):
// 1481 mutants, 1234 killed, 18 timeout, 229 survived - the module must
// reproduce Stryker's own reported score from the same JSON report shape.
const SPIKE_REPORT = {
  files: {
    "src/pool.js": {
      mutants: [
        ...Array.from({ length: 1234 }, () => ({ status: "Killed" })),
        ...Array.from({ length: 229 }, (_, i) => ({ status: "Survived", mutatorName: "StringLiteral", location: { start: { line: i + 1 } } })),
        ...Array.from({ length: 18 }, () => ({ status: "Timeout" })),
      ],
    },
  },
}

describe("buildMutationSummary: the score formula (Stryker's own)", () => {
  it("computes detected/(detected+survived+noCoverage) and renders the spike vector at 84.54%", () => {
    const { score, markdown } = buildMutationSummary(SPIKE_REPORT)
    assert.equal(score, (100 * (1234 + 18)) / 1481)
    assert.equal(markdown.split("\n").find((line) => line.startsWith("**Mutation score")), "**Mutation score: 84.54%** - 1252 killed-or-timeout of 1481 valid mutants")
  })

  it("counts NoCoverage into the valid set but not the detected set", () => {
    const { score } = buildMutationSummary({
      files: { "a.js": { mutants: [{ status: "Killed" }, { status: "Survived" }, { status: "NoCoverage" }] } },
    })
    assert.equal(score, (100 / 3))
  })

  it("excludes Ignored, CompileError and RuntimeError from the valid set (Stryker's semantics)", () => {
    const { score, valid } = buildMutationSummary({
      files: { "a.js": { mutants: [{ status: "Killed" }, { status: "Ignored" }, { status: "CompileError" }, { status: "RuntimeError" }] } },
    })
    assert.equal(valid, 1)
    assert.equal(score, 100)
  })

  it("renders one status row per nonzero class and omits zero rows", () => {
    const { markdown } = buildMutationSummary({ files: { "a.js": { mutants: [{ status: "Killed" }] } } })
    assert.match(markdown, /\| Killed \| 1 \|/)
    assert.ok(!markdown.includes("| Survived |"), "zero classes must not render as rows")
  })

  it("renders every nonzero class of the real spike vector, not just the first", () => {
    const { markdown } = buildMutationSummary(SPIKE_REPORT)
    assert.match(markdown, /\| Killed \| 1234 \|/)
    assert.match(markdown, /\| Timeout \| 18 \|/)
    assert.match(markdown, /\| Survived \| 229 \|/)
  })

  it("refuses a report with no files entry, and a report with zero valid mutants (typed, fail loud)", () => {
    assert.throws(() => buildMutationSummary({}), MutationSummaryRefusal)
    assert.throws(() => buildMutationSummary(null), MutationSummaryRefusal)
    assert.throws(() => buildMutationSummary({ files: { "a.js": { mutants: [{ status: "Ignored" }] } } }), MutationSummaryRefusal)
    for (const thrower of [() => buildMutationSummary({}), () => buildMutationSummary({ files: { "a.js": { mutants: [] } } })]) {
      assert.throws(thrower, (error) => error.message.includes("unusable"), "the refusal must name the unusable run, never render a fake score")
    }
  })
})

describe("buildMutationSummary: the survivor enumeration", () => {
  it("lists survivors with file, line and mutator, capped at a LITERAL 25 with an honest total", () => {
    // The bound is pinned against a literal, not the module's own constant:
    // a SURVIVOR_CAP drift (25 -> 5000 or 0) must fail this suite even
    // though the capping mechanics still work.
    assert.equal(SURVIVOR_CAP, 25)
    const survivorCount = 30
    const mutants = [{ status: "Killed" }, ...Array.from({ length: survivorCount }, (_, i) => ({ status: "Survived", mutatorName: `M${i}`, location: { start: { line: i + 1 } } }))]
    const { markdown, survivors: listed } = buildMutationSummary({ files: { "a.js": { mutants } } })
    assert.equal(listed.length, survivorCount)
    assert.match(markdown, /Surviving mutants \(25 of 30 shown/)
    const tableRows = markdown.split("\n").filter((line) => line.startsWith("| a.js |"))
    assert.equal(tableRows.length, 25, "the table itself must carry only the capped rows")
  })

  it("escapes every cell: a hostile file name cannot break the table or inject markdown", () => {
    const hostile = "evil|file\nname\twith `backticks` and [links](https://attacker.example)"
    const { markdown } = buildMutationSummary({
      files: { [hostile]: { mutants: [{ status: "Survived", mutatorName: "StringLiteral" }] } },
    })
    assert.ok(!markdown.includes("\nname"), "the newline must be collapsed - the row cannot split")
    assert.ok(markdown.includes("evil\\|file"), "the pipe must render escaped")
    assert.ok(markdown.includes("| evil\\|file name with `backticks` and [links](https://attacker.example) |"), "the row stays one line with the collapsed control characters")
  })

  it("escapeCell doubles backslashes first, collapses control characters, and clamps the length", () => {
    assert.equal(escapeCell("a\\b|c\rd\ne\tf"), "a\\\\b\\|c d e f")
    assert.equal(escapeCell("x".repeat(500)).length, 200)
    assert.equal(escapeCell(42), "42", "numeric lines render as strings")
  })
})

describe("the CLI (what the workflow's summary step invokes)", () => {
  it("appends the summary to GITHUB_STEP_SUMMARY and prints the score line (append, never overwrite)", () => {
    const dir = mkdtempSync(join(tmpdir(), "mutation-summary-"))
    try {
      const reportPath = join(dir, "mutation.json")
      const summaryPath = join(dir, "summary.md")
      writeFileSync(reportPath, JSON.stringify(SPIKE_REPORT))
      for (let run = 0; run < 2; run++) {
        const result = spawnSync(process.execPath, [cliPath, reportPath], {
          encoding: "utf8",
          env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath },
        })
        assert.equal(result.status, 0, `the CLI must exit 0: ${result.stderr}`)
        assert.match(result.stdout, /mutation score: 84\.54% \(229 surviving mutant\(s\)\)/)
      }
      const written = readFileSync(summaryPath, "utf8")
      assert.equal(written.split("**Mutation score").length - 1, 2, "two runs must APPEND two summaries - the runner may already hold other steps' summaries")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses typed with a non-zero exit when the report is missing or GITHUB_STEP_SUMMARY is unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "mutation-summary-"))
    try {
      const missing = spawnSync(process.execPath, [cliPath, join(dir, "absent.json")], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, "summary.md") },
      })
      assert.equal(missing.status, 1)
      assert.ok(missing.stderr.length > 0, "the refusal must be loud on stderr")
      const unset = spawnSync(process.execPath, [cliPath], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } })
      assert.equal(unset.status, 1)
      assert.match(unset.stderr, /GITHUB_STEP_SUMMARY is not set/)
      const extra = spawnSync(process.execPath, [cliPath, join(dir, "mutation.json"), "extra"], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, "summary.md") } })
      assert.equal(extra.status, 1, "a second positional must trip the usage guard")
      assert.match(extra.stderr, /usage:/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
