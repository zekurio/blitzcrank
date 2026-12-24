export interface ServerDeps {
  port: number
  stats: () => Promise<{ queued: number; watching: number }>
}

export type HealthServer = Bun.Server<undefined>

/**
 * The listener for `GET /healthz`. No gateway takes inbound HTTP: each one
 * connects to its platform itself.
 */
export function startHealthServer(deps: ServerDeps): HealthServer {
  return Bun.serve({
    port: deps.port,
    async fetch(request) {
      const pathStart = request.url.indexOf("/", request.url.indexOf("://") + 3)
      const rawPath = pathStart === -1 ? "/" : request.url.slice(pathStart)
      const queryStart = rawPath.indexOf("?")
      const pathname =
        queryStart === -1 ? rawPath : rawPath.slice(0, queryStart)
      if (request.method === "GET" && pathname === "/healthz") {
        return Response.json({ status: "ok", ...(await deps.stats()) })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    },
  })
}
