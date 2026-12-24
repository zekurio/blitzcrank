import { test } from "bun:test"
import assert from "node:assert/strict"

import { Effect } from "effect"

import type { Inbound } from "../src/gateway.ts"
import { admitEffect, Places } from "../src/gateways/fluxer/admission.ts"
import type { ChatArrival } from "../src/gateways/fluxer/chat.ts"
import { FluxerClient } from "../src/gateways/fluxer/client.ts"
import { messageContent } from "../src/gateways/fluxer/gateway.ts"

class LocalClient extends FluxerClient {
  override startThreadEffect() {
    return Effect.succeed({ id: "thread" })
  }

  override addThreadMemberEffect() {
    return Effect.void
  }
}

const message: ChatArrival = {
  id: "message",
  author: { id: "1", username: "member" },
  member: { roles: ["4"] },
  guildId: "guild",
  channelId: "support",
  inThread: false,
  webhook: false,
  kind: "default",
  content: "Film fehlt",
  mentions: [{ id: "5", username: "Sam" }],
  timestamp: "",
  referenced: undefined,
}

async function admit(arrival: ChatArrival, botRoleId: string | undefined) {
  const client = new LocalClient({ api: "", gateway: "" }, "")
  const channels = new Set(["support"])
  const triaged: string[] = []
  const submitted: Inbound[] = []
  await Effect.runPromise(
    admitEffect(arrival, {
      client,
      botId: "2",
      config: {
        instance: "",
        token: "",
        botRoleId,
        channels,
        users: new Set(),
        roles: new Set(["4"]),
        adminUsers: new Set(),
        adminRoles: new Set(),
        triageModel: "test",
        triageThreshold: 0.8,
      },
      places: new Places(client, channels, "2"),
      denial: "denied",
      triage: (text) => {
        triaged.push(text)
        return Effect.succeed({
          label: "stack",
          stack: 0.78,
          chat: 0.2,
          other: 0.02,
          confidence: 0.78,
        })
      },
      helper: { textEffect: () => Effect.succeed("Film") },
      intake: {
        opened: Effect.void,
        lost: () => Effect.void,
        submit: (event) => {
          submitted.push(event)
          return Effect.succeed("queued")
        },
      },
    }),
  )
  return { triaged, submitted }
}

test("a dedicated role mention admits stack at 0.78 and strips only bot mentions", async () => {
  const result = await admit(
    { ...message, content: "<@&3> Film fehlt <@5> <@&4> <@&3>" },
    "3",
  )
  assert.deepEqual(result.triaged, ["Film fehlt @Sam <@&4>"])
  assert.equal(result.submitted.length, 1)
  assert.equal(result.submitted[0]?.text, "Film fehlt @Sam <@&4>")
  assert.equal(result.submitted[0]?.admin, false)
})

test("other roles and unconfigured roles still need 0.8", async () => {
  for (const role of ["4", "2", undefined]) {
    const content = `<@&${role ?? "3"}> Film fehlt`
    const result = await admit(
      { ...message, content },
      role === undefined ? undefined : "3",
    )
    assert.deepEqual(result, { triaged: [content], submitted: [] })
  }
})

test("a bare role mention or an unauthorized author never reaches triage", async () => {
  const empty = { triaged: [], submitted: [] }
  assert.deepEqual(await admit({ ...message, content: "<@&3>" }, "3"), empty)
  assert.deepEqual(
    await admit(
      { ...message, content: "<@&3> Film fehlt", member: { roles: ["3"] } },
      "3",
    ),
    empty,
  )
})

test("user mentions and replies still address the bot", async () => {
  for (const arrival of [
    { ...message, content: "<@2> Film fehlt" },
    { ...message, content: "<@!2> Film fehlt" },
    {
      ...message,
      kind: "reply" as const,
      referenced: { ...message, author: { id: "2", username: "bot" } },
    },
  ]) {
    const result = await admit(arrival, "3")
    assert.deepEqual(result.triaged, ["Film fehlt"])
    assert.equal(result.submitted.length, 1)
  }
})

test("reply messages render the watch footer right above the model footer", () => {
  const rendered = messageContent({
    kind: "reply",
    text: "Grabbed a replacement release.",
    signature: "[blitzcrank w/ test:medium · 1.0k in · 200 out · $0.01]",
    usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.01 },
    watching: {
      text: "👀 Watching: Sonarr download",
      targets: [{ kind: "arr_download", service: "sonarr", itemId: 1 }],
    },
  })
  assert.equal(
    rendered,
    "Grabbed a replacement release.\n\n-# 👀 Watching: Sonarr download\n-# [blitzcrank w/ test:medium · 1.0k in · 200 out · $0.01]",
  )
})
