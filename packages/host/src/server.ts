export interface ServerDeps {
  port: number
  stats: () => { queued: number }
}

export type HealthServer = Bun.Server<undefined>

/**
 * The listener for `GET /healthz`. No gateway takes inbound HTTP: each one
 * connects to its platform itself.
 */
export function startHealthServer(deps: ServerDeps): HealthServer {
  return Bun.serve({
    port: deps.port,
    fetch(request) {
      const pathStart = request.url.indexOf("/", request.url.indexOf("://") + 3)
      const rawPath = pathStart === -1 ? "/" : request.url.slice(pathStart)
      const queryStart = rawPath.indexOf("?")
      const pathname =
        queryStart === -1 ? rawPath : rawPath.slice(0, queryStart)
      if (request.method === "GET" && pathname === "/healthz") {
        return Response.json({ status: "ok", ...deps.stats() })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    },
  })
}
