/**
 * discord-transport-mentions.test.ts — the real Discord transport must
 * never let bot output ping people. Discord parses @everyone / role /
 * user mentions in a bare-string send by default, so assistant text that
 * merely QUOTES a mention would notify the whole guild. Sends and edits
 * must carry allowedMentions: { parse: [] }.
 */
import { describe, expect, it, vi } from "vitest"
import { Redacted } from "effect"

const captured = vi.hoisted(() => ({
  sent: [] as unknown[],
  edited: [] as unknown[],
}))

vi.mock("discord.js", () => {
  class FakeClient {
    channels = {
      fetch: async (_channelId: string) => ({
        send: async (payload: unknown) => {
          captured.sent.push(payload)
          return { id: "msg-1" }
        },
        messages: {
          fetch: async (_messageId: string) => ({
            edit: async (payload: unknown) => {
              captured.edited.push(payload)
            },
          }),
        },
      }),
    }
    on(): void {}
  }
  return {
    Client: FakeClient,
    Events: { MessageCreate: "messageCreate", InteractionCreate: "interactionCreate", ClientReady: "ready", Error: "error" },
    GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4, DirectMessages: 8, GuildMessageReactions: 16 },
    Partials: { Channel: 1, Message: 2 },
  }
})

import { makeRealDiscordTransport } from "../src/adapters/discord.js"

describe("makeRealDiscordTransport mention suppression", () => {
  it("sends and edits with allowedMentions parse disabled", async () => {
    const transport = await makeRealDiscordTransport(Redacted.make("test-token"))
    await transport.send("chan-1", "quoting @everyone and <@123> here")
    await transport.edit("chan-1", "msg-1", "edited @here <@&456>")
    expect(captured.sent).toEqual([
      { content: "quoting @everyone and <@123> here", allowedMentions: { parse: [] } },
    ])
    expect(captured.edited).toEqual([
      { content: "edited @here <@&456>", allowedMentions: { parse: [] } },
    ])
  })
})
