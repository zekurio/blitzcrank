export type Command = { kind: "server" } | { kind: "run" } | { kind: "help" }

export const CLI_HELP = `Usage:
  blitzcrank                         Start the service and its Fluxer gateway
  blitzcrank run                     Answer one JSON event from stdin
  blitzcrank --help                  Show this help

API keys come from provider environment variables such as OPENAI_API_KEY, or
from the file OPENAI_API_KEY_FILE names.

run reads {"thread":"<id>","text":"<message>"} on stdin, with "admin":true
for an admin's message, and writes the run as JSON lines on stdout:
run.started, a step per tool call, reply, usage, and run.finished. Host logs go to stderr, and a failed run exits non-zero.
Run it again with the same thread and data directory to continue the
conversation. It uses the service's environment, but not its data directory
while the service runs.
`

export function parseCommand(args: string[]): Command {
  if (args.length === 0) return { kind: "server" }
  if (args.length === 1 && args[0] === "run") return { kind: "run" }
  const help = (arg: string | undefined) =>
    arg === "--help" || arg === "-h" || arg === "help"
  if (args.length === 1 && help(args[0])) return { kind: "help" }
  throw new Error("Invalid command. Run blitzcrank --help for usage.")
}
