import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DiscordAdapter } from "../src/discord/adapter.js";
import { discordAdapters } from "../src/discord/index.js";
import { loadConfig } from "../src/config.js";
import type { DenoiseFactory } from "../src/discord/noise.js";
import { silentLogger, createLogger, type Logger } from "../src/log.js";
import { Registry } from "../src/meeting.js";
import {
  FakeChannel,
  FakeGuild,
  FakeStt,
  fakeRuntime,
  interaction,
  member,
  message,
  pcm48,
  type FakeRuntime,
} from "./helpers/fakeDiscord.js";
import {
  openSse,
  startHarness,
  tempDir,
  until,
  writeSecret,
  type Harness,
} from "./helpers/harness.js";

const GUILD = "111111";
const CHANNEL = "222222";
const stt = new FakeStt();
let rt: FakeRuntime;
let h: Harness | undefined;
let guild: FakeGuild;
let channel: FakeChannel;

beforeAll(async () => {
  await stt.start();
});
afterAll(async () => {
  await stt.stop();
});

async function boot(
  env: Record<string, string> = {},
  log?: Logger,
  denoiser?: DenoiseFactory,
): Promise<void> {
  rt = fakeRuntime(denoiser ? { denoiser } : {});
  guild = new FakeGuild(GUILD);
  channel = new FakeChannel(CHANNEL);
  channel.members.set("500001", member("500001", "Ana"));
  channel.members.set("500009", member("500009", "SomeBot", true));
  guild.channelsById.set(CHANNEL, channel);
  rt.client.guildMap.set(GUILD, guild);
  const dir = tempDir();
  h = await startHarness(
    {
      QUORUM_DISCORD_TOKEN_FILE: writeSecret(dir, "discord", "discord-bot-token"),
      QUORUM_TRANSCRIBE_URL: stt.url,
      QUORUM_TRANSCRIBE_TOKEN_FILE: writeSecret(dir, "stt", "stt-token"),
      QUORUM_TRANSCRIBE_LANGUAGE: "en",
      QUORUM_DISCORD_MIN_SEGMENT_MS: "100",
      QUORUM_DISCORD_MAX_SEGMENT_S: "2",
      ...env,
    },
    discordAdapters(async () => rt),
    log,
  );
  await until(() => guild.commandSets.length > 0);
}

beforeEach(() => {
  stt.bodies = [];
  stt.replies = [];
});
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function H(): Harness {
  if (!h) throw new Error("not booted");
  return h;
}

async function joinDiscord(extra: Record<string, unknown> = {}): Promise<string> {
  const r = await H().call("meeting.join", {
    platform: "discord",
    guild_id: GUILD,
    channel_id: CHANNEL,
    ...extra,
  });
  expect(r).toMatchObject({ ok: true, platform: "discord", state: "live" });
  return r.meeting_id as string;
}

describe("Discord typed chat", () => {
  it("emits chat events for people typing in the voice channel's text chat only", async () => {
    await boot();
    expect(rt.client.opts).toEqual({ messageContent: true });
    const id = await joinDiscord();
    const sse = await openSse(`${H().q.url}/events?meeting_id=${id}`);
    rt.client.emit("messageCreate", message({ content: "  can hive take notes?  " }));
    rt.client.emit("messageCreate", message({ channelId: "333333", content: "other channel" }));
    rt.client.emit("messageCreate", message({ guildId: "999999", content: "other guild" }));
    rt.client.emit("messageCreate", message({ bot: true, authorId: "500009", content: "a bot" }));
    rt.client.emit("messageCreate", message({ authorId: "424242", content: "ourselves" }));
    rt.client.emit("messageCreate", message({ webhookId: "77777", content: "a webhook" }));
    rt.client.emit("messageCreate", message({ content: "   " }));
    rt.client.emit(
      "messageCreate",
      message({ authorId: "500077", member: null, content: "no member" }),
    );
    await sse.waitFor((e) => e.filter((x) => x.type === "chat").length === 2);
    await new Promise((r) => setTimeout(r, 20));
    const chats = sse.events.filter((e) => e.type === "chat");
    expect(chats).toEqual([
      {
        type: "chat",
        meeting_id: id,
        seq: 1,
        author: { id: "500001", name: "Ana" },
        text: "can hive take notes?",
        at: "2026-11-16T12:00:00.000Z",
      },
      expect.objectContaining({
        seq: 2,
        author: { id: "500077", name: "Ana G" },
        text: "no member",
      }),
    ]);
    sse.close();
    await H().call("meeting.leave", { meeting_id: id });
    rt.client.emit("messageCreate", message({ content: "after leave" }));
  });

  it("logs in again without MessageContent when Discord refuses the intent, keeping voice", async () => {
    const lines: string[] = [];
    const r0 = fakeRuntime();
    r0.client.rejectIntents = true;
    const a = new DiscordAdapter({
      runtime: r0,
      registry: new Registry(1000),
      log: createLogger("debug", (l) => lines.push(l)),
      config: loadConfig({ QUORUM_DISCORD_COMMANDS: "off" }),
      transcriber: undefined,
    });
    await a.start("t");
    expect(a.isReady).toBe(true);
    expect(r0.clients.map((c) => c.opts)).toEqual([
      { messageContent: true },
      { messageContent: false },
    ]);
    expect(r0.clients[0]?.destroyed).toBe(true);
    expect(lines.filter((l) => l.includes("MessageContent intent is not enabled"))).toHaveLength(1);
    // The login-phase close (4014) belongs to the login path, not to the gateway gauge.
    expect(lines.filter((l) => l.includes("gateway connection lost"))).toHaveLength(0);
    await a.close();
    expect(r0.clients[1]?.destroyed).toBe(true);

    const r1 = fakeRuntime();
    r1.client.loginError = new Error("Used disallowed intents");
    const b = new DiscordAdapter({
      runtime: r1,
      registry: new Registry(1000),
      log: silentLogger,
      config: loadConfig({ QUORUM_DISCORD_COMMANDS: "off" }),
      transcriber: undefined,
    });
    // The first client rejects login outright; the replacement (a fresh FakeClient) logs in.
    await b.start("t");
    expect(b.isReady).toBe(true);
    expect(r1.clients.map((c) => c.opts)).toEqual([
      { messageContent: true },
      { messageContent: false },
    ]);
  });

  it("still fails on other login errors", async () => {
    const r0 = fakeRuntime();
    r0.client.loginError = new Error("TOKEN_INVALID");
    const a = new DiscordAdapter({
      runtime: r0,
      registry: new Registry(1000),
      log: silentLogger,
      config: loadConfig({}),
      transcriber: undefined,
    });
    await expect(a.start("t")).rejects.toThrow("TOKEN_INVALID");
  });
});

describe("/hive slash commands", () => {
  it("raises a requested event hive approves with meeting.join, and /hive leave removes the bot", async () => {
    await boot();
    const all = await openSse(`${H().q.url}/events`);
    const i1 = interaction({ sub: "join" });
    rt.client.emit("interactionCreate", i1);
    await all.waitFor((e) => e.some((x) => x.state === "requested"));
    const req = all.events.find((x) => x.state === "requested");
    expect(req).toMatchObject({
      type: "state",
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
      requested_by: { id: "900001", name: "Requester" },
    });
    expect(i1.replies[0]).toMatchObject({
      flags: 64,
      content: expect.stringContaining("Asked hive to join"),
    });

    const again = interaction({ sub: "join" });
    rt.client.emit("interactionCreate", again);
    await until(() => again.replies.length === 1);
    expect(again.replies[0]?.content).toMatch(/waiting for approval/);

    const approved = await H().call("meeting.join", {
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
    });
    expect(approved).toMatchObject({ ok: true, meeting_id: req?.meeting_id, state: "live" });

    const here = interaction({ sub: "join" });
    rt.client.emit("interactionCreate", here);
    await until(() => here.replies.length === 1);
    expect(here.replies[0]?.content).toMatch(/already here/);

    const leave = interaction({ sub: "leave", channelId: null });
    rt.client.emit("interactionCreate", leave);
    await until(() => leave.replies.length === 1);
    expect(H().q.quorum.registry.get(req?.meeting_id as string)?.reason).toBe("leave_command");
    expect(rt.connections[0]?.destroyed).toBe(true);
    all.close();
  });

  it("does not count a pending request against its own approval at QUORUM_MAX_MEETINGS (#347)", async () => {
    await boot({ QUORUM_MAX_MEETINGS: "1" });
    rt.client.emit("interactionCreate", interaction({ sub: "join" }));
    await until(() => H().q.quorum.registry.all().length === 1);
    const pending = H().q.quorum.registry.all()[0];
    expect(pending?.state).toBe("requested");

    // The request still holds the only slot against any other meeting.
    const other = { platform: "discord", guild_id: "999999", channel_id: "333333" };
    expect(await H().call("meeting.join", other)).toMatchObject({
      ok: false,
      error: { code: "rate_limited" },
    });

    expect(await joinDiscord()).toBe(pending?.id);
  });

  it("logs transcript buffer overflow on a meeting born from /hive join (#259)", async () => {
    const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = {
      debug: () => undefined,
      info: (msg, fields) => lines.push({ msg, fields }),
      warn: () => undefined,
      error: () => undefined,
    };
    await boot({ QUORUM_TRANSCRIPT_BUFFER: "2" }, log);
    // The slash command creates the Meeting; approving it reuses that exact instance, so the
    // eviction wiring has to live on the adapter's construction too, not only the service's.
    rt.client.emit("interactionCreate", interaction({ sub: "join" }));
    await until(() =>
      H()
        .q.quorum.registry.all()
        .some((m) => m.state === "requested"),
    );
    const requested = H()
      .q.quorum.registry.all()
      .find((m) => m.state === "requested");
    const approved = await H().call("meeting.join", {
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
    });
    expect(approved).toMatchObject({ ok: true, meeting_id: requested?.id, state: "live" });

    const conn = rt.connections[0];
    if (!conn) throw new Error("no connection");
    const speakers = ["500010", "500011", "500012"];
    for (const userId of speakers) {
      channel.members.set(userId, member(userId, `Sim ${userId.slice(-1)}`, true));
      conn.speaking.emit("start", userId);
      const stream = conn.streams.get(userId);
      for (let i = 0; i < 25; i++) stream?.emit("data", pcm48(20));
      stream?.emit("end");
    }
    await until(() => H().q.quorum.registry.get(requested?.id as string)?.lastSeq === 3);

    // Seq 1 was evicted from both bounded buffers (QUORUM_TRANSCRIPT_BUFFER=2).
    const tr = await H().call("transcript.read", { meeting_id: requested?.id as string });
    expect(tr).toMatchObject({ ok: true, next_seq: 3, truncated: true });
    const overflows = lines.filter(
      (l) => l.msg === "transcript buffer overflow: oldest history dropped",
    );
    expect(overflows.map((l) => l.fields?.buffer).sort()).toEqual(["replay", "segments"]);
    for (const line of overflows) {
      expect(line.fields).toMatchObject({
        meeting_id: requested?.id,
        from_seq: 1,
        buffer_size: 2,
      });
    }
  });

  it("lets hive decline a request, expires stale ones, and answers misuse", async () => {
    await boot({ QUORUM_DISCORD_REQUEST_TTL_S: "1" });
    rt.client.emit("interactionCreate", interaction({ sub: "join" }));
    await until(() => H().q.quorum.registry.all().length === 1);
    const pending = H().q.quorum.registry.all()[0];
    expect(await H().call("meeting.leave", { meeting_id: pending?.id })).toEqual({
      ok: true,
      state: "ended",
    });
    expect(pending?.reason).toBe("declined");

    rt.client.emit("interactionCreate", interaction({ sub: "join", channelId: "444444" }));
    await until(() =>
      H()
        .q.quorum.registry.all()
        .some((m) => m.channelId === "444444"),
    );
    const stale = H()
      .q.quorum.registry.all()
      .find((m) => m.channelId === "444444");
    await until(() => stale?.state === "ended", 2500);
    expect(stale?.reason).toBe("request_expired");

    const cases = [
      [interaction({ sub: "join", channelId: null }), /Join a voice channel first/],
      [interaction({ sub: "join", guildId: null }), /in a server/],
      [interaction({ sub: "leave" }), /not in a voice channel/],
    ] as const;
    for (const [i, msg] of cases) {
      rt.client.emit("interactionCreate", i);
      await until(() => i.replies.length === 1);
      expect(i.replies[0]?.content).toMatch(msg);
    }
    const other = interaction({ sub: "join", command: "other" });
    const notChat = interaction({ sub: "join", chat: false });
    const unknownSub = interaction({ sub: "dance" });
    rt.client.emit("interactionCreate", other);
    rt.client.emit("interactionCreate", notChat);
    rt.client.emit("interactionCreate", unknownSub);
    const broken = interaction({ sub: "join", channelId: null });
    broken.reply = async () => {
      throw new Error("interaction expired");
    };
    rt.client.emit("interactionCreate", broken);
    await new Promise((r) => setTimeout(r, 20));
    expect(other.replies.length + notChat.replies.length + unknownSub.replies.length).toBe(0);
  });
});
