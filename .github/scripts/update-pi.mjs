import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"

const SCOPE = "@earendil-works/"
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const SRI_SHA256 = /^sha256-[A-Za-z0-9+/=]+$/
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"]
const NIX_PACKAGE = "nix/package.nix"
const HASH_PATTERN = /hash = "sha256-[A-Za-z0-9+/=]+";/g

function workspaceManifestPaths() {
  const dirs = readdirSync("packages", { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join("packages", entry.name, "package.json"))
    .toSorted()
  return ["package.json", ...dirs]
}

function readManifest(file) {
  return JSON.parse(readFileSync(file, "utf8"))
}

function readPinnedPackages(files, loadManifest) {
  const found = []
  for (const file of files) {
    const manifest = loadManifest(file)
    if (!manifest) continue
    for (const field of DEP_FIELDS) {
      const deps = manifest[field]
      if (!deps || typeof deps !== "object") continue
      for (const [name, version] of Object.entries(deps)) {
        if (name.startsWith(SCOPE) && typeof version === "string") {
          found.push({ file, field, name, version })
        }
      }
    }
  }
  return found
}

function parseSemver(version) {
  const match = SEMVER.exec(version)
  if (!match) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ?? "",
  }
}

function compareSemver(a, b) {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) {
    throw new Error(`Invalid semver comparison: ${a} vs ${b}`)
  }
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (left.pre === right.pre) return 0
  if (left.pre === "") return 1
  if (right.pre === "") return -1
  return left.pre.localeCompare(right.pre)
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status === 404) return undefined
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`)
  }
  return res.json()
}

function writeOutputs(values) {
  const out = process.env.GITHUB_OUTPUT
  if (!out) return
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`)
  appendFileSync(out, `${lines.join("\n")}\n`)
}

async function resolveTarget(requested, firstPackage) {
  if (requested !== "") return requested
  const meta = await fetchJson(
    `https://registry.npmjs.org/${encodeURIComponent(firstPackage)}/latest`,
  )
  if (!meta || typeof meta.version !== "string") {
    throw new Error(`Could not resolve latest version for ${firstPackage}`)
  }
  return meta.version
}

async function resolveCommand() {
  const pinned = readPinnedPackages(workspaceManifestPaths(), readManifest)
  if (pinned.length === 0) {
    throw new Error(`No ${SCOPE}* dependencies found in workspace manifests`)
  }
  const uniqueNames = [...new Set(pinned.map((entry) => entry.name))].toSorted()
  const uniqueVersions = [...new Set(pinned.map((entry) => entry.version))]
  const current = uniqueVersions.toSorted(compareSemver)[0]
  const requested = (process.env.TARGET_VERSION ?? "").trim()
  if (requested !== "" && !SEMVER.test(requested)) {
    throw new Error(`Invalid TARGET_VERSION: ${requested}`)
  }

  const target = await resolveTarget(requested, uniqueNames[0])
  const needsBump =
    requested !== ""
      ? uniqueVersions.some((version) => version !== target)
      : uniqueVersions.some((version) => compareSemver(target, version) > 0)

  if (!needsBump) {
    const result = { changed: "false", current, target }
    writeOutputs(result)
    console.log(JSON.stringify(result))
    return
  }

  const missing = []
  for (const name of uniqueNames) {
    const published = await fetchJson(
      `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(target)}`,
    )
    if (!published) missing.push(name)
  }
  if (missing.length > 0) {
    const message = `Version ${target} is not published yet for: ${missing.join(", ")}`
    if (requested !== "") throw new Error(message)
    console.log(message)
    const result = { changed: "false", current, target }
    writeOutputs(result)
    return
  }

  const result = {
    changed: "true",
    current,
    target,
    packages: uniqueNames.join(", "),
  }
  writeOutputs(result)
  console.log(JSON.stringify(result))
}

function checkRefCommand(ref, target) {
  if (!ref || !SEMVER.test(target ?? "")) {
    throw new Error("Usage: check-ref <git-ref> <version>")
  }
  const tracked = execFileSync(
    "git",
    ["ls-tree", "-r", "--name-only", ref, "--", "package.json", "packages"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(
      (file) =>
        file === "package.json" ||
        /^packages\/[^/]+\/package\.json$/.test(file),
    )
  const pinned = readPinnedPackages(tracked, (file) =>
    JSON.parse(
      execFileSync("git", ["show", `${ref}:${file}`], { encoding: "utf8" }),
    ),
  )
  const matches =
    pinned.length > 0 && pinned.every((entry) => entry.version === target)
  const result = { matches: matches ? "true" : "false" }
  writeOutputs(result)
  console.log(JSON.stringify(result))
}

function bumpCommand(target) {
  if (!SEMVER.test(target ?? "")) {
    throw new Error(`Invalid target version: ${target ?? ""}`)
  }
  const pinned = readPinnedPackages(workspaceManifestPaths(), readManifest)
  const files = [...new Set(pinned.map((entry) => entry.file))]
  for (const file of files) {
    const manifest = readManifest(file)
    for (const field of DEP_FIELDS) {
      const deps = manifest[field]
      if (!deps || typeof deps !== "object") continue
      for (const name of Object.keys(deps)) {
        if (name.startsWith(SCOPE)) {
          deps[name] = target
        }
      }
    }
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
  }
}

function setNixHashCommand(hash) {
  if (!SRI_SHA256.test(hash ?? "")) {
    throw new Error(`Invalid SRI sha256 hash: ${hash ?? ""}`)
  }
  const source = readFileSync(NIX_PACKAGE, "utf8")
  const matches = [...source.matchAll(HASH_PATTERN)]
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 pnpmDeps hash in ${NIX_PACKAGE}, found ${matches.length}`,
    )
  }
  writeFileSync(NIX_PACKAGE, source.replace(HASH_PATTERN, `hash = "${hash}";`))
}

const COMMANDS = {
  resolve: () => resolveCommand(),
  "check-ref": ([ref, target]) => checkRefCommand(ref, target),
  bump: ([target]) => bumpCommand(target),
  "set-nix-hash": ([hash]) => setNixHashCommand(hash),
}

const [command, ...args] = process.argv.slice(2)
const handler = command ? COMMANDS[command] : undefined
if (!handler) {
  throw new Error(
    "Usage: update-pi.mjs <resolve|check-ref|bump|set-nix-hash> [...args]",
  )
}
await handler(args)
