import { Effect } from "effect"

import { ToolError } from "../tools/errors.ts"

const MAX_ERROR_DETAIL_CHARS = 8_000
const MAX_STDERR_BYTES = 64 * 1024

/** A contained file must not open playlists, other files, or network inputs. */
export const MEDIA_INPUT_ARGS = [
  "-protocol_whitelist",
  "file,pipe",
  "-format_whitelist",
  "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,asf,flv,ogg",
]

/**
 * Runs a local helper binary (ffprobe, ffmpeg) and returns its stdout. Never
 * uses a shell: arguments are passed as an array, so nothing in a path or id
 * can be interpreted as a command. A failure carries the tail of the helper's
 * own stderr, which the model gets back as the tool error.
 */
export function execFileEffect(
  file: string,
  args: string[],
  opts: { signal: AbortSignal; timeoutMs: number; maxBufferBytes: number },
): Effect.Effect<Buffer, ToolError> {
  return Effect.tryPromise({
    try: async (interruption) => {
      const signal = AbortSignal.any([interruption, opts.signal])
      if (signal.aborted) {
        throw new Error("aborted")
      }
      const proc = Bun.spawn([file, ...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      let killedReason: string | undefined
      const abort = (reason: string) => {
        killedReason ??= reason
        proc.kill()
      }
      const onAbort = () => abort("aborted")
      signal.addEventListener("abort", onAbort, { once: true })
      const timer = setTimeout(
        () => abort(`timed out after ${opts.timeoutMs}ms`),
        opts.timeoutMs,
      )
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          readBounded(proc.stdout, opts.maxBufferBytes, () =>
            abort(`stdout exceeded ${opts.maxBufferBytes} bytes`),
          ),
          readTail(proc.stderr, MAX_STDERR_BYTES),
          proc.exited,
        ])
        if (killedReason !== undefined) {
          throw withStderr(new Error(killedReason), stderr)
        }
        if (exitCode !== 0) {
          throw withStderr(new Error(`exited with code ${exitCode}`), stderr)
        }
        return Buffer.from(stdout.buffer, stdout.byteOffset, stdout.byteLength)
      } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
      }
    },
    catch: (cause) => {
      const error = cause as Error & { stderr?: string }
      const stderr = (error.stderr ?? "").trim()
      const detail =
        stderr.length <= MAX_ERROR_DETAIL_CHARS
          ? stderr
          : `... [omitted ${stderr.length - MAX_ERROR_DETAIL_CHARS} chars]\n${stderr.slice(-MAX_ERROR_DETAIL_CHARS)}`
      return new ToolError({
        message: `${file} failed: ${detail || error.message}`,
      })
    },
  })
}

function withStderr(error: Error, stderr: string): Error & { stderr: string } {
  return Object.assign(error, { stderr })
}

async function readBounded(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  maxBytes: number,
  onOverflow: () => void,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        onOverflow()
        await reader.cancel()
        return new Uint8Array(0)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

async function readTail(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  maxBytes: number,
): Promise<string> {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
      while (total > maxBytes && chunks.length > 1) {
        const dropped = chunks.shift()!
        total -= dropped.byteLength
      }
    }
  } finally {
    reader.releaseLock()
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  const tail =
    output.byteLength <= maxBytes
      ? output
      : output.subarray(output.byteLength - maxBytes)
  return new TextDecoder().decode(tail)
}
