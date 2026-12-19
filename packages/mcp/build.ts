import { rm } from "node:fs/promises"
import path from "node:path"

const root = import.meta.dir
const outdir = path.join(root, "dist")

await rm(outdir, { recursive: true, force: true })

// Compile to a standalone native bytecode executable (`dist/blitzcrank-mcp`).
// Disabling autoload of dotenv/bunfig/package.json and running from `/$bunfs`
// cuts startup filesystem walks (including `/nix/store` getdents64 on NixOS).
const result = await Bun.build({
  entrypoints: [path.join(root, "src/cli.ts")],
  compile: {
    outfile: path.join(outdir, "blitzcrank-mcp"),
    autoloadDotenv: false,
    autoloadBunfig: false,
    autoloadPackageJson: false,
  },
  target: "bun",
  format: "cjs",
  minify: true,
  bytecode: true,
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
for (const log of result.logs) {
  if (log.level === "error") {
    console.error(log)
    process.exit(1)
  }
}
