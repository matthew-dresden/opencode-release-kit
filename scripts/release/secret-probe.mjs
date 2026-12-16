// secret-probe.mjs - the post-write secret probe: after a kit-driven secret
// write, the probe asserts the STORED value's shape (always-on refusals plus
// declared length bounds and char classes) so a mis-stored secret fails loud
// at write time, not at release time. The probe never logs the value: every
// refusal and the one-line ok summary carry masked evidence only (length and
// per-class counts), so the value itself never lands in a workflow log.
//
// The always-on refusals encode the 2026-12-16 production incident as shape:
// `gh secret set NAME --body -` stored the literal one-character dash as
// GH_APP_ID when its stdin pipe failed, so a stored value that IS a dash (or
// is empty, is whitespace-padded, or carries control characters) is a
// mis-stored secret by construction. The remediation names the working form
// (the direct argument, `gh secret set NAME --body "value"`).
//
// The CLI reads the value from an environment variable (default
// SECRET_PROBE_VALUE; the reusable probe workflow binds it through the
// step's env: mapping) - the value is never an argv flag, and any attempt to
// pass one is the typed refusal. github.com callers invoke it through
// .github/workflows/secret-probe.yml; a standalone run after a local write is
// the same command.
import { pathToFileURL } from "node:url"

export class SecretProbeError extends Error {
  constructor(component, problem, input, remediation) {
    super(`secret-probe ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "SecretProbeError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

// The required char classes. digits/lowercase/uppercase are presence checks
// (the count lands in the masked evidence); hex is a whole-value shape: every
// character a hex digit (case-insensitive).
const CHAR_CLASSES = {
  digits: (value) => (value.match(/[0-9]/g) ?? []).length,
  lowercase: (value) => (value.match(/[a-z]/g) ?? []).length,
  uppercase: (value) => (value.match(/[A-Z]/g) ?? []).length,
}
const CLASS_NAMES = Object.keys(CHAR_CLASSES)
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/
const HEX_ONLY = /^[0-9a-f]+$/i

const classCounts = (value) => {
  const digits = CHAR_CLASSES.digits(value)
  const lowercase = CHAR_CLASSES.lowercase(value)
  const uppercase = CHAR_CLASSES.uppercase(value)
  const symbols = value.length - digits - lowercase - uppercase
  return { length: value.length, digits, lowercase, uppercase, symbols }
}

const observedOf = (value) => {
  const observed = Object.entries(classCounts(value))
    .map(([name, count]) => `${name}=${count}`)
    .join(", ")
  return HEX_ONLY.test(value) ? `${observed}, hex=ok` : `${observed}, hex=no`
}

const remediationOf = (name) => `re-set the secret with gh secret set ${name} --body "value" (never the stdin form --body -) and re-run the probe`

// probeSecretShape - the pure shape check: ok with a masked summary, or a
// typed SecretProbeError whose message never carries the value.
export function probeSecretShape({ name, value, minLength, maxLength, require: requiredClasses }) {
  if (typeof name !== "string" || name.trim() === "") {
    throw new SecretProbeError("name", "the secret name is empty (the probe names the stored secret it reports on)", String(name ?? null), "pass the stored secret's NAME - a label, never the value")
  }
  const label = name
  const classes = requiredClasses ?? []
  if (!Array.isArray(classes) || classes.some((klass) => typeof klass !== "string")) {
    throw new SecretProbeError("class", "the required char classes must be an array of names", String(requiredClasses ?? null), `pass class names from ${CLASS_NAMES.join(", ")}`)
  }
  for (const klass of classes) {
    if (!Object.hasOwn(CHAR_CLASSES, klass) && klass !== "hex") {
      throw new SecretProbeError("class", `the required char class "${klass}" is not one of the known classes`, klass, `pass class names from ${CLASS_NAMES.join(", ")}, hex`)
    }
  }
  if (minLength !== undefined && (typeof minLength !== "number" || !Number.isInteger(minLength) || minLength < 0)) {
    throw new SecretProbeError("input", "the minimum length must be a non-negative integer", String(minLength), "pass --min-length as a non-negative integer")
  }
  if (maxLength !== undefined && (typeof maxLength !== "number" || !Number.isInteger(maxLength) || maxLength < 1)) {
    throw new SecretProbeError("input", "the maximum length must be a positive integer", String(maxLength), "pass --max-length as a positive integer")
  }
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    throw new SecretProbeError("input", "the minimum length exceeds the maximum length", `min=${minLength}; max=${maxLength}`, "pass a window the stored value can actually fall inside")
  }
  const refuse = (problem) => new SecretProbeError("shape", problem, label, remediationOf(label))
  if (typeof value !== "string") {
    throw refuse(`the stored value is not a string (observed: type=${typeof value})`)
  }
  if (value === "") {
    throw refuse("the stored value is empty (observed: length=0)")
  }
  if (value === "-") {
    throw refuse(`the stored value is the literal one-character dash - the --body - stdin-form signature (the 2026-12-16 GH_APP_ID incident; observed: ${observedOf(value)})`)
  }
  const leading = value.length - value.trimStart().length
  const trailing = value.length - value.trimEnd().length
  if (leading > 0 || trailing > 0) {
    throw refuse(`the stored value carries stray whitespace (observed: length=${value.length}, leading=${leading}, trailing=${trailing})`)
  }
  const controls = (value.match(CONTROL_CHARACTER) ?? []).length
  if (controls > 0) {
    throw refuse(`the stored value carries control characters (observed: length=${value.length}, control=${controls})`)
  }
  if (minLength !== undefined && value.length < minLength) {
    throw refuse(`the stored value is shorter than the required minimum (observed: ${observedOf(value)}; required: length>=${minLength})`)
  }
  if (maxLength !== undefined && value.length > maxLength) {
    throw refuse(`the stored value is longer than the allowed maximum (observed: ${observedOf(value)}; required: length<=${maxLength})`)
  }
  const observed = observedOf(value)
  for (const klass of classes) {
    if (klass === "hex") {
      if (!HEX_ONLY.test(value)) {
        throw refuse(`the stored value is not all-hex (the required class "hex"; observed: ${observed})`)
      }
      continue
    }
    if (CHAR_CLASSES[klass](value) === 0) {
      throw refuse(`the stored value is missing the required char class "${klass}" (observed: ${observed})`)
    }
  }
  return { ok: true, summary: `secret-probe probe: ${label} shape ok (observed: ${observed})` }
}

const KNOWN_FLAGS = ["--name", "--env-var", "--min-length", "--max-length", "--require"]

const flagValue = (argv, flag) => {
  const at = argv.indexOf(flag)
  return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
}

// the CLI: `probe` subcommand - the release arm's probe step after a secret
// write. The value rides the bound environment (never an argv); ok is one
// masked line on stdout with exit 0; every refusal is a typed line on stderr
// with exit 1.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
export async function runCli(argv, { env = process.env } = {}) {
  const fail = (line) => {
    process.stderr.write(`${line}\n`)
    return { code: 1, stdout: "", stderr: `${line}\n` }
  }
  const usage = `node scripts/release/secret-probe.mjs probe --name <NAME> [--env-var VAR] [--min-length N] [--max-length N] [--require ${CLASS_NAMES.join(",")},hex]`
  try {
    if (argv[0] !== "probe") {
      throw new SecretProbeError("input", `the subcommand must be "probe" (the post-write shape probe)`, argv[0] === undefined ? "(no subcommand)" : String(argv[0]), `run: ${usage}`)
    }
    const rest = argv.slice(1)
    const valueFlag = rest.find((token) => typeof token === "string" && token.startsWith("--") && !KNOWN_FLAGS.includes(token))
    if (valueFlag !== undefined) {
      throw new SecretProbeError("input", `the flag "${valueFlag}" is not a probe flag (the value itself is never an argv flag)`, valueFlag, `bind the stored value to an environment variable and run: ${usage}`)
    }
    const name = flagValue(rest, "--name")
    const envVar = flagValue(rest, "--env-var") ?? "SECRET_PROBE_VALUE"
    const minLengthRaw = flagValue(rest, "--min-length")
    const maxLengthRaw = flagValue(rest, "--max-length")
    const requireRaw = flagValue(rest, "--require")
    if (typeof name !== "string" || name.trim() === "") {
      throw new SecretProbeError("input", "a secret name is required (--name)", String(name ?? "(none)"), `run: ${usage}`)
    }
    const parseLength = (raw, flag) => {
      if (raw === undefined) return undefined
      if (!/^\d+$/.test(raw)) {
        throw new SecretProbeError("input", `${flag} must be a non-negative integer`, raw, `run: ${usage}`)
      }
      return Number(raw)
    }
    const minLength = parseLength(minLengthRaw, "--min-length")
    const maxLength = parseLength(maxLengthRaw, "--max-length")
    const requiredClasses = requireRaw === undefined || requireRaw === "" ? [] : requireRaw.split(",").map((klass) => klass.trim()).filter((klass) => klass !== "")
    if (!(envVar in env)) {
      throw new SecretProbeError("env", `the ${envVar} environment is absent (the probe reads the STORED value from the environment the caller bound)`, `(the ${envVar} environment)`, `bind the stored secret to the ${envVar} environment (the probe workflow's env: mapping, SECRET_PROBE_VALUE: \${{ secrets.value }}) and re-run`)
    }
    const value = env[envVar]
    const { summary } = probeSecretShape({ name, value, minLength, maxLength, require: requiredClasses })
    process.stdout.write(`${summary}\n`)
    return { code: 0, stdout: `${summary}\n`, stderr: "" }
  } catch (error) {
    const line = error instanceof SecretProbeError ? error.message : `secret-probe input: ${error.message}; input=(see the README usage section); remediation=run: ${usage}`
    return fail(line)
  }
}

if (isMain) {
  const code = (await runCli(process.argv.slice(2))).code
  if (code !== 0) process.exit(code)
}
