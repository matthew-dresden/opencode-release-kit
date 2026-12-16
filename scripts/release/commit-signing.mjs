// commit-signing.mjs - the signed-release-commits capability of the kit's
// release pipeline, OPT-IN (the RELEASE_COMMIT_SIGNING environment; the
// default stays the unsigned pipeline, byte-identical). GitHub's REST
// commit POST (scripts/release/release-branch.mjs) builds the commit
// object server-side and does not sign it, so a verified release commit
// needs the kit to construct the same object text GitHub will build, sign
// it with an SSH signing key, and hand the signature to the POST as the
// `signature` field - GitHub then adds the gpgsig header and the commit
// carries a Verified badge when the key is a verified signing key of the
// committer identity's account.
//
// The pieces, each with one job:
//   - buildCommitObjectText: git's commit object format, byte-level - tree,
//     parents in order, author, committer, blank line, message (with its
//     trailing newline); dates serialize as "<epoch> +0000" (UTC-only
//     contract: GitHub serializes an ISO instant with the given offset, so
//     the kit demands Z-suffixed instants and floors to whole seconds).
//   - attachCommitSignatureHeader: the gpgsig header per git's object
//     format - the armor's first line rides the header line, every other
//     line is prefixed with one space, and a trailing armor newline is
//     normalized away (a space-only continuation line would corrupt the
//     object). This is the exact object text GitHub reconstructs from the
//     POST body; the tests prove it round-trips through a real git
//     repository (hash-object / cat-file / verify-commit).
//   - signCommitObject: the one process edge - `ssh-keygen -Y sign -n git`
//     over the object text with the signing key staged into a scratch
//     directory (mode 0700) as a 0600 file, stdin detached so a passphrase
//     prompt can never hang the release, the scratch removed on every path
//     (a leftover key copy is a typed refusal, never a silent skip), and
//     every refusal redacts key material that an edge error might carry.
//   - prepareSignedCommit: the integration seam - validates the signing
//     config, builds the object text, signs it, and answers the commit
//     POST body's exact extra fields (message, author, committer,
//     signature). The private key never leaves this module: the answered
//     body carries name/email/date identity objects only.
//   - signingFromEnv: the flag. RELEASE_COMMIT_SIGNING unset/empty/0/false
//     answers null (off); 1/true turns the capability on with
//     RELEASE_SSH_SIGNING_KEY (the OpenSSH private signing key, fetched at
//     runtime from AWS SSM - the estate's secrets broker - into the step's
//     environment), RELEASE_SIGNING_NAME and RELEASE_SIGNING_EMAIL (the
//     commit identity, which must match the account holding the verified
//     signing key). Any other flag value is a typed refusal: a
//     misconfiguration is never silently off.
//
// Signature math: the SSHSIG signature covers the object text WITHOUT the
// gpgsig header (the payload is the canonical text the builder answers);
// object hashes stay SHA-1 (github.com repositories are SHA-1; the REST
// shas are 40-hex). Tag signing is deliberately out of scope.
//
// Every refusal follows the house format
// "commit-signing <component>: <problem>; input=<input>; remediation=<remediation>"
// with safe inputs only - never the private key, never a token. Components:
// config, key, sign.

import { execFile as execFileCallback } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const execFileImplDefault = promisify(execFileCallback)

const SHA_PATTERN = /^[0-9a-f]{40}$/
const UTC_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const MAX_IDENTITY_LENGTH = 200
const MAX_EMAIL_LENGTH = 254

// Typed error: names the component, the failing input, and the remediation.
// The input segment is the caller's responsibility to keep safe; the
// redaction helper below guards the one edge that could carry key material.
export class CommitSigningError extends Error {
  constructor(component, problem, input, remediation) {
    super(`commit-signing ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "CommitSigningError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

// redactKeyMaterial - replace the key's text and EVERY line of the key
// (markers included, no length threshold: the final base64 line of an
// ed25519 key is short) with a stated marker, so an edge error surfaces its
// cause without surfacing the key. The text is CRLF-normalized before
// matching, so a CRLF-echoed fragment cannot evade the match. The marker is
// explicit: redaction here is a log-hygiene measure on an error path, never
// a suppression of the failure itself.
const redactKeyMaterial = (text, privateKey) => {
  let redacted = String(text).replace(/\r\n/g, "\n")
  const normalizedKey = String(privateKey).replace(/\r\n/g, "\n")
  for (const material of new Set([normalizedKey, ...normalizedKey.split("\n")])) {
    if (material === "") continue
    while (redacted.includes(material)) redacted = redacted.replace(material, "(redacted)")
  }
  return redacted
}

const checkIdentity = (kind, value) => {
  if (typeof value !== "string" || value === "" || value.length > (kind === "name" ? MAX_IDENTITY_LENGTH : MAX_EMAIL_LENGTH)) {
    throw new CommitSigningError("config", `${kind} must be a non-empty string within its length bound`, typeof value === "string" ? value.slice(0, 60) : String(value), "pass the release identity through RELEASE_SIGNING_NAME and RELEASE_SIGNING_EMAIL")
  }
  if (value !== value.trim()) {
    throw new CommitSigningError("config", `${kind} carries leading or trailing whitespace`, value.slice(0, 60), "pass the identity without padding")
  }
  if (/[\n\r]/.test(value) || value.includes("<") || value.includes(">")) {
    throw new CommitSigningError("config", `${kind} carries characters the object format cannot carry verbatim (newline, <, >)`, value.slice(0, 60), "pass a plain name and a plain email")
  }
  if (kind === "email" && (value.includes("@") === false || /\s/.test(value))) {
    throw new CommitSigningError("config", "email must be a plain address containing @ and no whitespace", value.slice(0, 60), "pass the account email the verified signing key is registered on")
  }
  return value
}

// checkPrivateKeyShape - the one private-key shape guard, shared by the
// config validator and the sign edge (the two refusal voices differ only in
// component and safe input).
const checkPrivateKeyShape = (component, input, remediation, privateKey) => {
  if (typeof privateKey !== "string" || privateKey.includes("-----BEGIN") === false || privateKey.includes("PRIVATE KEY-----") === false) {
    throw new CommitSigningError(component, "the signing key is not a private key in an armored format", input, remediation)
  }
  return privateKey
}

// checkUtcInstant - the one UTC-instant guard: the canonicalization
// contract serializes exactly '<epoch> +0000', so only Z-suffixed instants
// parse into the object text.
const checkUtcInstant = (value) => {
  if (typeof value !== "string" || UTC_INSTANT_PATTERN.test(value) === false || Number.isFinite(Date.parse(value)) === false) {
    throw new CommitSigningError("config", "date must be a UTC instant (YYYY-MM-DDTHH:MM:SSZ)", typeof value === "string" ? value.slice(0, 60) : String(value), "the canonicalization contract serializes exactly '<epoch> +0000'; pass a Z-suffixed instant")
  }
  return value
}

// validateSigningConfig - the typed gate over the signing configuration:
// identity, UTC instant, and an OpenSSH-flavored private key. Runs before
// any API call can fire, in both the CLI path (signingFromEnv) and the
// publish path (publishReleaseBranch), so a misconfigured signing mode
// writes nothing anywhere.
export function validateSigningConfig({ name, email, privateKey, date }) {
  const checkedName = checkIdentity("name", name)
  const checkedEmail = checkIdentity("email", email)
  checkUtcInstant(date)
  checkPrivateKeyShape("config", "(the RELEASE_SSH_SIGNING_KEY environment)", "fetch the dedicated SSH signing key from AWS SSM into the step environment at runtime; never inline it in a workflow file", privateKey)
  return { name: checkedName, email: checkedEmail, privateKey, date }
}

// signingFromEnv - the flag parser. OFF is the default and the explicit
// 0/false; 1/true is on; anything else refuses typed so a misconfigured
// caller fails loudly instead of silently releasing unsigned.
export function signingFromEnv(env, date) {
  const requested = env?.RELEASE_COMMIT_SIGNING
  if (requested === undefined || requested === null || requested === "") return null
  const flag = String(requested).toLowerCase()
  if (flag === "0" || flag === "false") return null
  if (flag !== "1" && flag !== "true") {
    throw new CommitSigningError("config", "RELEASE_COMMIT_SIGNING accepts only 1, true (on) or 0, false (off)", String(requested).slice(0, 60), "set RELEASE_COMMIT_SIGNING=1 to opt in, or unset it to release unsigned (the default)")
  }
  if (typeof date !== "string" || DATE_PATTERN.test(date) === false) {
    throw new CommitSigningError("config", "the release date must be YYYY-MM-DD to derive the commit instant", typeof date === "string" ? date.slice(0, 60) : String(date), "pass --date YYYY-MM-DD; the signing path stamps the commit at that date's UTC midnight (no clock reads in the kit)")
  }
  return validateSigningConfig({
    name: env.RELEASE_SIGNING_NAME,
    email: env.RELEASE_SIGNING_EMAIL,
    privateKey: env.RELEASE_SSH_SIGNING_KEY,
    date: `${date}T00:00:00Z`,
  })
}

// normalizeCommitMessage - the object format ends the message with a
// newline; the builder and the answered POST body share the rule once here.
export function normalizeCommitMessage(message) {
  if (typeof message !== "string" || message.trim() === "") {
    throw new CommitSigningError("config", "the commit message must be a non-empty string", typeof message === "string" ? message.slice(0, 60) : String(message), "the release PR's commit subject is chore(release): <tag>")
  }
  return message.endsWith("\n") ? message : `${message}\n`
}

const commitInstant = (date) => {
  checkUtcInstant(date)
  return Math.floor(Date.parse(date) / 1000)
}

const identLine = (label, { name, email, date }) => `${label} ${name} <${email}> ${commitInstant(date)} +0000`

// buildCommitObjectText - the canonical unsigned object text: the bytes the
// signature covers and (with the gpgsig header attached) the bytes GitHub
// reconstructs server-side from the POST body. Headers carry no blank line,
// so the first blank line is always the header/body boundary.
export function buildCommitObjectText({ tree, parents, author, committer, message }) {
  if (typeof tree !== "string" || SHA_PATTERN.test(tree) === false) {
    throw new CommitSigningError("config", "tree must be a full 40-hex commit tree sha", typeof tree === "string" ? tree.slice(0, 60) : String(tree), "the tree sha comes from the created tree's REST response")
  }
  if (!Array.isArray(parents) || parents.some((parent) => typeof parent !== "string" || SHA_PATTERN.test(parent) === false)) {
    throw new CommitSigningError("config", "parents must be a list of full 40-hex commit shas (empty for a root commit)", JSON.stringify(parents ?? null)?.slice(0, 200), "the parents name the tip (and, on refresh, the base); order is preserved into the object")
  }
  // The builder is the last line of defense for the identity's shape: the
  // object format carries the name and email verbatim between < and >, so
  // any punctuation or newline there corrupts the object's bytes (and
  // GitHub's reconstruction of them).
  for (const [kind, identity] of [["author", author], ["committer", committer]]) {
    if (identity === null || typeof identity !== "object") {
      throw new CommitSigningError("config", `${kind} must be an object with name, email and date`, String(identity), "pass { name, email, date } for both the author and the committer")
    }
    checkIdentity("name", identity.name)
    checkIdentity("email", identity.email)
    commitInstant(identity.date)
  }
  const messageText = normalizeCommitMessage(message)
  const headers = [`tree ${tree}`, ...parents.map((parent) => `parent ${parent}`), identLine("author", author), identLine("committer", committer)].join("\n")
  return `${headers}\n\n${messageText}`
}

// attachCommitSignatureHeader - the gpgsig header per git's object format:
// the armor's first line rides the header line, the rest are one-space
// prefixed continuation lines, and trailing armor newlines are normalized
// away (git's continuation grammar ends at the first line not starting
// with a space - a space-only line would corrupt the object).
export function attachCommitSignatureHeader(objectText, armored) {
  const lines = String(armored).replace(/\r\n/g, "\n").split("\n")
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  for (let at = 0; at < lines.length; at += 1) lines[at] = lines[at].replace(/\r$/, "")
  if (lines[0] !== "-----BEGIN SSH SIGNATURE-----" || lines[lines.length - 1] !== "-----END SSH SIGNATURE-----") {
    throw new CommitSigningError("config", "the signature is not a complete armored SSH signature", "(an armored signature)", "pass the ssh-keygen -Y sign output verbatim")
  }
  const boundary = objectText.indexOf("\n\n")
  if (boundary === -1) {
    throw new CommitSigningError("config", "the object text carries no header/body boundary", "(the object text)", "pass buildCommitObjectText's answer")
  }
  const gpgsig = [`gpgsig ${lines[0]}`, ...lines.slice(1).map((line) => ` ${line}`)].join("\n")
  return `${objectText.slice(0, boundary)}\n${gpgsig}${objectText.slice(boundary)}`
}

// signCommitObject - the one process edge: stage the key into a scratch
// directory (0700) as a 0600 file, sign the object text with
// `ssh-keygen -Y sign -n git`, read the armor, remove the scratch on every
// path. stdin is detached: a passphrase-protected key fails at EOF instead
// of hanging the release. Every refusal states itself; key material that an
// edge error carries is redacted with an explicit marker.
export async function signCommitObject({ objectText, privateKey, sshKeygenPath = "ssh-keygen", execFileImpl = execFileImplDefault, tempRoot }) {
  checkPrivateKeyShape("key", "(the signing key)", "fetch the dedicated SSH signing key from AWS SSM into the step environment at runtime", privateKey)
  if (typeof objectText !== "string" || objectText === "") {
    throw new CommitSigningError("sign", "the object text must be a non-empty string", "(the object text)", "pass buildCommitObjectText's answer")
  }
  const scratchDir = mkdtempSync(join(typeof tempRoot === "string" && tempRoot !== "" ? tempRoot : tmpdir(), "commit-signing-"))
  let outcome
  try {
    const keyPath = join(scratchDir, "signing-key")
    const payloadPath = join(scratchDir, "object.txt")
    try {
      writeFileSync(keyPath, privateKey, { mode: 0o600 })
      writeFileSync(payloadPath, objectText, { mode: 0o600 })
    } catch (error) {
      throw new CommitSigningError("key", `the signing-key scratch could not be staged (${redactKeyMaterial(error?.message ?? "", privateKey)})`, "(the scratch directory)", "check the runner's temporary-directory space and permissions, then re-run")
    }
    let edge
    try {
      edge = await execFileImpl(sshKeygenPath, ["-Y", "sign", "-n", "git", "-f", keyPath, payloadPath], { stdio: ["ignore", "pipe", "pipe"] })
    } catch (error) {
      const detail = redactKeyMaterial(error?.stderr ?? error?.message ?? "", privateKey)
      throw new CommitSigningError("sign", `ssh-keygen -Y sign failed (${detail})`, "(the release commit's object text)", "check that ssh-keygen (OpenSSH >= 8.0) is on PATH and that RELEASE_SSH_SIGNING_KEY is an unencrypted OpenSSH private key")
    }
    let armored
    try {
      armored = readFileSync(`${payloadPath}.sig`, "utf8")
    } catch (error) {
      throw new CommitSigningError("sign", `ssh-keygen produced no signature file (${redactKeyMaterial(error?.message ?? "", privateKey)})`, "(the release commit's object text)", "check the ssh-keygen version (-Y sign needs OpenSSH >= 8.0), then re-run")
    }
    outcome = { armored: armored.replace(/\r\n/g, "\n").replace(/\n+$/, "") }
  } catch (error) {
    outcome = { error }
  }
  let cleanupError = null
  try {
    rmSync(scratchDir, { recursive: true, force: true })
  } catch (error) {
    cleanupError = error
  }
  if (cleanupError !== null) {
    const primary = outcome.error !== undefined ? `; the sign step had also failed (${redactKeyMaterial(outcome.error?.message ?? "", privateKey)})` : ""
    throw new CommitSigningError(
      "key",
      `the signing-key scratch could not be removed (${redactKeyMaterial(cleanupError.message, privateKey)})${primary}`,
      "(the scratch directory)",
      "a leftover key copy is a security finding: remove the runner's temporary directory by hand and investigate the filesystem failure, then re-run",
    )
  }
  if (outcome.error !== undefined) throw outcome.error
  return outcome
}

// prepareSignedCommit - the integration seam: the publish path calls this
// only when the flag is on, with the created tree, the chosen parents and
// the release message, and receives the commit POST body's exact shape -
// message (normalized once here), tree, parents, author, committer,
// signature. The private key never leaves this module: the identity objects
// carry name/email/date only.
export async function prepareSignedCommit({ signing, tree, parents, message }) {
  const config = validateSigningConfig(signing)
  const messageText = normalizeCommitMessage(message)
  const objectText = buildCommitObjectText({ tree, parents, author: config, committer: config, message: messageText })
  const { armored } = await signCommitObject({ objectText, privateKey: config.privateKey })
  const identity = { name: config.name, email: config.email, date: config.date }
  return {
    commitBody: {
      message: messageText,
      tree,
      parents,
      author: identity,
      committer: identity,
      signature: armored,
    },
  }
}
