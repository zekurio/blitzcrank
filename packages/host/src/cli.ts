import { CLI_HELP, parseCommand, type Command } from "./cli-command.ts"

const args = process.argv.slice(2)

function parseOrExit(): Command | undefined {
  try {
    return parseCommand(args)
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Command failed.")
    process.exitCode = 1
    return undefined
  }
}

const command = parseOrExit()
if (command !== undefined) {
  if (command.kind === "help") {
    console.log(CLI_HELP)
  } else {
    void dispatch(command)
  }
}

async function dispatch(selected: Exclude<Command, { kind: "help" }>) {
  if (selected.kind === "server") {
    const server = await import("./index.ts")
    server.runServerMain()
    return
  }
  if (selected.kind === "run") {
    const host = await import("./index.ts")
    host.runEventMain()
    return
  }
  const auth = await import("./auth.ts")
  auth.runAuthMain(selected.command)
}
