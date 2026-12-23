import { Effect } from "effect"

import type { JsonValue, Signal } from "../../http.ts"
import {
  isNumber,
  isString,
  objectList,
  stringList,
  type JsonObject,
} from "../../json.ts"
import { toolFail, type ToolFailure } from "../../tools/errors.ts"
import { arrList, type ArrApi } from "../arr/client.ts"
import { scalars } from "../arr/compact.ts"

/** An indexer as the other reads need it: who it is and where it answers. */
export interface Indexer {
  id: number
  name: string
  /** Hosts a log line may name the indexer by when it leaves out its name. */
  hosts: string[]
  record: JsonObject
}

export function readIndexers(
  api: ArrApi,
  signal: Signal,
): Effect.Effect<Indexer[], ToolFailure> {
  return arrList(api, "/api/v1/indexer", { signal }).pipe(
    Effect.flatMap((records) => {
      const indexers = records.flatMap((record) =>
        isNumber(record.id) && isString(record.name)
          ? [
              {
                id: record.id,
                name: record.name,
                hosts: indexerHosts(record),
                record,
              },
            ]
          : [],
      )
      return indexers.length === records.length
        ? Effect.succeed(indexers)
        : toolFail("prowlarr returned an indexer without a readable id or name")
    }),
  )
}

/** The one indexer `indexerId` names, or every indexer without one. */
export function selectIndexers(
  indexers: readonly Indexer[],
  indexerId: number | undefined,
): Effect.Effect<readonly Indexer[], ToolFailure> {
  if (indexerId === undefined) return Effect.succeed(indexers)
  const wanted = indexers.filter((indexer) => indexer.id === indexerId)
  return wanted.length > 0
    ? Effect.succeed(wanted)
    : toolFail(`prowlarr has no indexer ${indexerId}`)
}

/**
 * One indexer with its failure state. Its settings hold API keys, cookies,
 * and passwords, so they are never passed on. `statuses` lists only indexers
 * Prowlarr is holding back right now.
 */
export function compactIndexer(
  indexer: Indexer,
  statuses: readonly JsonObject[],
): JsonObject {
  const status = statuses.find((entry) => entry.indexerId === indexer.id)
  return {
    ...scalars(indexer.record, [
      "id",
      "name",
      "enable",
      "protocol",
      "priority",
      "supportsSearch",
      "supportsRss",
    ]),
    ...(status === undefined
      ? { heldBack: false }
      : {
          heldBack: true,
          ...scalars(status, [
            "disabledTill",
            "initialFailure",
            "mostRecentFailure",
          ]),
        }),
  }
}

/** `baseUrl` is the only setting read, and only its host leaves this file. */
function indexerHosts(record: JsonObject): string[] {
  const configured = objectList(record.fields)
    .filter((field) => field.name === "baseUrl")
    .map((field) => field.value)
  return [
    ...new Set(
      [...configured, ...stringList(record.indexerUrls)].flatMap(hostOf),
    ),
  ]
}

function hostOf(value: JsonValue | undefined): string[] {
  const host = isString(value) ? URL.parse(value)?.hostname : undefined
  return host ? [host] : []
}
