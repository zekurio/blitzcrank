import { readFileSync } from "node:fs"

const KEY_FILE = /^([A-Z0-9_]+_API_KEY)_FILE$/

/**
 * Reads every `<NAME>_API_KEY_FILE` into `<NAME>_API_KEY`, so a key can come
 * from a file wherever the host or the SDK takes one from the environment.
 * Files are read once, at startup. No error carries a file's content.
 */
export function loadKeyFiles(env: NodeJS.ProcessEnv = process.env): void {
  for (const [variable, file] of Object.entries(env)) {
    const name = KEY_FILE.exec(variable)?.[1]
    if (name === undefined || !file) continue
    if (env[name])
      throw new Error(`${name} and ${variable} are both set; keep one`)
    const key = readFileSync(file, "utf8").trim()
    if (key === "" || /\s/.test(key))
      throw new Error(`${variable} must name a file that holds one API key`)
    env[name] = key
  }
}
