import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DiscordAdapter } from "../src/discord/adapter.js";
import { HIVE_COMMAND, discordCommand } from "../src/discord/shared.js";
import { discordAdapters } from "../src/discord/index.js";
import { loadConfig } from "../src/config.js";
import type { DenoiseFactory } from "../src/discord/noise.js";
import { silentLogger, createLogger, type Logger } from "../src/log.js";
import { Meeting, Registry } from "../src/meeting.js";
import type { Transcriber } from "../src/transcribe.js";
import {
  FakeChannel,
  FakeGuild,
  FakeStt,
  fakeRuntime,
  interaction,
  member,
  pcm48,
  type FakeRuntime,
} from "./helpers/fakeDiscord.js";
import {
  openSse,
  startHarness,
  tempDir,
  TOKEN,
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

describe("DiscordAdapter lifecycle", () => {
  function adapter(rt0: FakeRuntime, env: Record<string, string> = {}) {
    const config = loadConfig({ QUORUM_TRANSCRIBE_URL: "http://stt", ...env });
    const lines: string[] = [];
    const a = new DiscordAdapter({
      runtime: rt0,
      registry: new Registry(1000),
      log: createLogger("debug", (l) => lines.push(l)),
      config,
      transcriber: undefined,
    });
    return { a, lines };
  }

  it("registers global commands, skips with off, and logs registration failures", async () => {
    const r1 = fakeRuntime();
    const { a } = adapter(r1, { QUORUM_DISCORD_COMMANDS: "global" });
    await a.start("t");
    expect(a.isReady).toBe(true);
    expect(r1.client.appCommands).toEqual([[HIVE_COMMAND]]);
    const g = new FakeGuild("777777");
    r1.client.emit("guildCreate", g);
    expect(g.commandSets).toEqual([]);
    await a.close();
    expect(r1.client.destroyed).toBe(true);

    const r2 = fakeRuntime();
    const { a: off } = adapter(r2, { QUORUM_DISCORD_COMMANDS: "off" });
    await off.start("t");
    expect(r2.client.appCommands).toEqual([]);

    const r3 = fakeRuntime();
    const bad = new FakeGuild("888888");
    bad.commandError = new Error("Missing Access");
    r3.client.guildMap.set(bad.id, bad);
    const { a: guildScoped, lines } = adapter(r3);
    await guildScoped.start("t");
    expect(lines.some((l) => l.includes("Missing Access"))).toBe(true);
    const late = new FakeGuild("999999");
    r3.client.emit("guildCreate", late);
    await until(() => late.commandSets.length === 1);

    const r4 = fakeRuntime();
    r4.client.application.commands.set = async () => {
      throw new Error("global refused");
    };
    const { a: g4, lines: l4 } = adapter(r4, { QUORUM_DISCORD_COMMANDS: "global" });
    await g4.start("t");
    expect(l4.some((l) => l.includes("global refused"))).toBe(true);
  });

  it("registers and answers the command under QUORUM_DISCORD_COMMAND_NAME", async () => {
    const r = fakeRuntime();
    const g = new FakeGuild("777777");
    r.client.guildMap.set(g.id, g);
    const { a } = adapter(r, { QUORUM_DISCORD_COMMAND_NAME: "notes" });
    await a.start("t");
    expect(g.commandSets).toEqual([[discordCommand("notes")]]);
    expect(discordCommand("notes").description).toBe(
      "Ask notes to take notes in your voice channel",
    );

    const old = interaction({ sub: "join", command: "hive" });
    r.client.emit("interactionCreate", old);
    const cases = [
      [interaction({ sub: "join", command: "notes", guildId: null }), "Use /notes in a server."],
      [
        interaction({ sub: "join", command: "notes", channelId: null }),
        "Join a voice channel first, then run /notes join.",
      ],
      [interaction({ sub: "leave", command: "notes" }), "Notes is not in a voice channel here."],
      [
        interaction({ sub: "join", command: "notes" }),
        "Asked notes to join this voice channel. It joins once approved.",
      ],
      [interaction({ sub: "join", command: "notes" }), "Notes is already waiting for approval."],
    ] as const;
    for (const [i, msg] of cases) {
      r.client.emit("interactionCreate", i);
      await until(() => i.replies.length === 1);
      expect(i.replies[0]?.content).toBe(msg);
    }
    expect(old.replies).toEqual([]);
    await a.close();
  });

  it("answers platform_unavailable before login completes and ends live meetings on close", async () => {
    await boot();
    const id = await joinDiscord();
    await H().q.close();
    expect(H().q.quorum.registry.get(id)?.reason).toBe("shutdown");
    expect(rt.client.destroyed).toBe(true);
    h = await startHarness(
      { QUORUM_DISCORD_TOKEN_FILE: writeSecret(tempDir(), "d", "tok") },
      discordAdapters(async () => {
        const slow = fakeRuntime();
        slow.client.login = () => new Promise(() => undefined);
        return slow;
      }),
    );
    expect(
      await H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: CHANNEL }),
    ).toMatchObject({
      error: { code: "platform_unavailable", message: expect.stringContaining("still connecting") },
    });
  });
});

describe("Discord voice watchdog", () => {
  function lines(): { push(l: string): void; warns(): string[] } {
    const out: string[] = [];
    return { push: (l) => out.push(l), warns: () => out.filter((l) => l.includes('"warn"')) };
  }

  /** A meeting that stalls with no event at all, exactly like the live 2026-12-02 incident. */
  function stall(conn: { state: { status: string } }): void {
    conn.state.status = "signalling";
  }

  async function metricsText(): Promise<string> {
    return (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
  }

  it("warns, rejoins the channel once and recovers reception when the connection stalls silently", async () => {
    const log = lines();
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" }, createLogger("info", log.push));
    const id = await joinDiscord();
    const first = rt.connections[0];
    if (!first) throw new Error("no connection");
    stall(first);
    await until(() => rt.connections.length === 2, 5000);
    expect(first.destroyed).toBe(true);
    expect(log.warns().some((l) => l.includes("voice connection stalled"))).toBe(true);
    expect(log.warns().some((l) => l.includes('"status":"signalling"'))).toBe(true);
    expect(log.warns().some((l) => l.includes(`"guild_id":"${GUILD}"`))).toBe(true);
    // The meeting never pretended to be over: it stayed live and the new connection hears speech.
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    // The stall and the recovery are counted, not only logged; no meeting was lost to audio.
    const recovered = await metricsText();
    expect(recovered).toMatch(/^quorum_discord_voice_rejoins_total 1$/m);
    // Seeded at 0 when the Discord adapter registers (#513), so "no meeting was lost to
    // audio" reads 0, not a missing series.
    expect(recovered).toMatch(/^quorum_discord_voice_failures_total 0$/m);
    const sse = await openSse(`${H().q.url}/events?meeting_id=${id}`);
    const conn = rt.connections[1];
    conn?.speaking.emit("start", "500001");
    const s = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20));
    s?.emit("end");
    await sse.waitFor((e) => e.some((x) => x.type === "segment"));
    expect(sse.events.find((e) => e.type === "segment")).toMatchObject({
      speaker: { id: "500001", name: "Ana" },
      text: "hello from discord",
    });
    sse.close();
  });

  it("logs a voice connection's errors instead of letting them end the process", async () => {
    const log = lines();
    await boot({}, createLogger("info", log.push));
    const id = await joinDiscord();
    // An EventEmitter throws an "error" nobody listens for.
    rt.connections[0]?.emit("error", new Error("egress proxy refused voice.test:443: HTTP 403"));
    expect(
      log
        .warns()
        .some((l) => l.includes("voice connection error") && l.includes("refused voice.test:443")),
    ).toBe(true);
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
  });

  it("fails the meeting as audio_connection_lost when the rejoin cannot re-establish voice", async () => {
    const log = lines();
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" }, createLogger("info", log.push));
    const id = await joinDiscord();
    const sse = await openSse(`${H().q.url}/events?meeting_id=${id}`);
    rt.readyError = true; // the rejoin's connection never becomes Ready
    stall(rt.connections[0] as { state: { status: string } });
    await until(() => H().q.quorum.registry.get(id)?.state === "failed", 5000);
    expect(H().q.quorum.registry.get(id)?.reason).toBe("audio_connection_lost");
    expect(log.warns().some((l) => l.includes("audio connection was lost"))).toBe(true);
    for (const c of rt.connections) expect(c.destroyed).toBe(true);
    // hive sees the failed state on /events, so it can surface the loss and re-invite.
    await sse.waitFor((e) => e.some((x) => x.type === "state" && x.state === "failed"));
    expect(sse.events.find((e) => e.type === "state" && e.state === "failed")).toMatchObject({
      reason: "audio_connection_lost",
    });
    expect(await H().call("chat.post", { meeting_id: id, text: "x" })).toMatchObject({
      error: { code: "not_live" },
    });
    // The rejoin and the loss it could not recover are both counted, not only logged.
    const lostRejoin = await metricsText();
    expect(lostRejoin).toMatch(/^quorum_discord_voice_rejoins_total 1$/m);
    expect(lostRejoin).toMatch(/^quorum_discord_voice_failures_total 1$/m);
    sse.close();
  });

  it("fails the meeting without a second rejoin when the connection dies again", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" });
    const id = await joinDiscord();
    stall(rt.connections[0] as { state: { status: string } });
    await until(() => rt.connections.length === 2, 5000);
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    stall(rt.connections[1] as { state: { status: string } });
    await until(() => H().q.quorum.registry.get(id)?.state === "failed", 5000);
    expect(H().q.quorum.registry.get(id)?.reason).toBe("audio_connection_lost");
    expect(rt.connections).toHaveLength(2); // no second rejoin was attempted
    expect(rt.connections[1]?.destroyed).toBe(true);
    // One rejoin, then the loss: both counters moved exactly once each.
    const diedAgain = await metricsText();
    expect(diedAgain).toMatch(/^quorum_discord_voice_rejoins_total 1$/m);
    expect(diedAgain).toMatch(/^quorum_discord_voice_failures_total 1$/m);
  });

  it("leaves a quiet room alone: a Ready connection is healthy however long the silence", async () => {
    const log = lines();
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" }, createLogger("info", log.push));
    const id = await joinDiscord();
    // Nobody speaks for well past the watchdog window.
    await new Promise((r) => setTimeout(r, 170));
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(rt.connections).toHaveLength(1);
    // The harness's MCP client opens GET /mcp, which quorum refuses with a rate-limited warn; that
    // is the transport, not the voice connection this test is about.
    expect(log.warns().filter((l) => !l.includes("mcp request rejected"))).toHaveLength(0);
  });

  it("rides out a brief disconnect that recovers on its own", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" });
    const id = await joinDiscord();
    const conn = rt.connections[0];
    rt.recover = true; // @discordjs/voice's own reconnect succeeds
    conn?.emit("stateChange", { status: "ready" }, { status: "disconnected" });
    conn?.emit("stateChange", { status: "disconnected" }, { status: "signalling" });
    conn?.emit("stateChange", { status: "signalling" }, { status: "ready" });
    await new Promise((r) => setTimeout(r, 170));
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(rt.connections).toHaveLength(1);
  });

  it("does nothing when the watchdog is off (QUORUM_DISCORD_AUDIO_WATCHDOG_S=0)", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0" });
    const id = await joinDiscord();
    stall(rt.connections[0] as { state: { status: string } });
    await new Promise((r) => setTimeout(r, 170));
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(rt.connections).toHaveLength(1);
    expect(rt.connections[0]?.destroyed).toBe(false);
  });

  it("ignores late state changes of the connection a rejoin replaced", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" });
    const id = await joinDiscord();
    const old = rt.connections[0];
    if (!old) throw new Error("no connection");
    stall(old);
    await until(() => rt.connections.length === 2, 5000);
    // Events from the retired connection must not end or fail the meeting.
    old.emit("stateChange", { status: "destroyed" }, { status: "destroyed" });
    old.emit("stateChange", { status: "ready" }, { status: "disconnected" });
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(H().q.quorum.registry.get(id)?.reason).toBeUndefined();
  });

  it("ignores the replaced connection's events while a rejoin is in flight", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" });
    const id = await joinDiscord();
    const old = rt.connections[0];
    if (!old) throw new Error("no connection");
    const fetch = rt.client.guilds.fetch.bind(rt.client.guilds);
    rt.client.guilds.fetch = async (gid: string) => {
      // Fires while the rejoin has already torn the old connection down.
      old.emit("stateChange", { status: "signalling" }, { status: "destroyed" });
      await new Promise((r) => setTimeout(r, 60));
      return fetch(gid);
    };
    stall(old);
    await until(() => rt.connections.length === 2, 5000);
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(H().q.quorum.registry.get(id)?.reason).toBeUndefined();
  });

  it("clears the watchdog of a live record a later join replaced, and of a meeting that ended", async () => {
    const rt2 = fakeRuntime();
    const g2 = new FakeGuild(GUILD);
    const c2 = new FakeChannel(CHANNEL);
    c2.members.set("500001", member("500001", "Ana"));
    g2.channelsById.set(CHANNEL, c2);
    rt2.client.guildMap.set(GUILD, g2);
    const registry2 = new Registry(1000);
    const adapter = new DiscordAdapter({
      runtime: rt2,
      registry: registry2,
      log: silentLogger,
      config: loadConfig({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" }),
      transcriber: { transcribe: async () => "x" } as unknown as Transcriber,
    });
    await adapter.start("t");
    const meeting = new Meeting({ platform: "discord", bufferSize: 10 });
    meeting.guildId = GUILD;
    meeting.channelId = CHANNEL;
    registry2.add(meeting);

    // A join that replaces the meeting's live record must retire the old record's watchdog: it
    // must not rejoin a connection the newer record owns. (The service never joins a Discord
    // meeting twice; the adapter still defends itself.)
    await adapter.join(meeting, { displayName: "Hive notes", voice: false });
    stall(rt2.connections[0] as { state: { status: string } });
    await adapter.join(meeting, { displayName: "Hive notes", voice: false });
    expect(rt2.connections).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 170));
    expect(meeting.state).toBe("live");
    expect(rt2.connections).toHaveLength(2); // the stale watchdog did not rejoin

    // A meeting that ended outside the adapter's teardown is likewise left alone by the tick.
    const second = new Meeting({ platform: "discord", bufferSize: 10 });
    second.guildId = GUILD;
    second.channelId = CHANNEL;
    registry2.add(second);
    await adapter.join(second, { displayName: "Hive notes", voice: false });
    second.setState("ended", "left");
    stall(rt2.connections[2] as { state: { status: string } });
    await new Promise((r) => setTimeout(r, 170));
    expect(rt2.connections).toHaveLength(3); // the tick cleared the watchdog instead of rejoining

    // A meeting that lost its channel addressing fails as audio_connection_lost.
    const third = new Meeting({ platform: "discord", bufferSize: 10 });
    third.guildId = GUILD;
    third.channelId = CHANNEL;
    registry2.add(third);
    await adapter.join(third, { displayName: "Hive notes", voice: false });
    third.channelId = undefined;
    stall(rt2.connections[3] as { state: { status: string } });
    await until(() => third.state === "failed", 5000);
    expect(third.reason).toBe("audio_connection_lost");

    // A channel that stopped being a voice channel cannot be rejoined either.
    const fourth = new Meeting({ platform: "discord", bufferSize: 10 });
    fourth.guildId = GUILD;
    fourth.channelId = CHANNEL;
    registry2.add(fourth);
    await adapter.join(fourth, { displayName: "Hive notes", voice: false });
    c2.voice = false;
    stall(rt2.connections[4] as { state: { status: string } });
    await until(() => fourth.state === "failed", 5000);
    expect(fourth.reason).toBe("audio_connection_lost");
    await adapter.close();
  });
});

describe("Discord gateway observability", () => {
  /** The discord gauge from /metrics: the meeting-degraded runbook's health signal. */
  async function gauge(): Promise<number> {
    const text = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    return Number(/quorum_adapter_connected\{adapter="discord"\} (\d)/.exec(text)?.[1]);
  }

  async function untilGauge(want: number, timeoutMs = 4000): Promise<void> {
    const start = Date.now();
    while ((await gauge()) !== want) {
      if (Date.now() - start > timeoutMs) throw new Error(`gauge did not reach ${want}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  it("logs the loss, drops the gauge past the grace and restores it on resume", async () => {
    const out: string[] = [];
    await boot(
      { QUORUM_DISCORD_GATEWAY_GRACE_S: "0.1" },
      createLogger("info", (l) => out.push(l)),
    );
    const warns = () => out.filter((l) => l.includes('"warn"'));
    expect(await gauge()).toBe(1);

    rt.client.emit("shardDisconnect", { code: 1006 }, 0);
    expect(warns().some((l) => l.includes("gateway connection lost"))).toBe(true);
    expect(warns().some((l) => l.includes('"code":1006'))).toBe(true);
    // Within the grace the gauge stays up: discord.js reconnects on its own.
    rt.client.emit("shardReconnecting", 0);
    expect(out.some((l) => l.includes("gateway reconnecting"))).toBe(true);
    expect(await gauge()).toBe(1);

    await untilGauge(0);
    expect(warns().some((l) => l.includes("reporting disconnected"))).toBe(true);
    // A disconnect during an already-reported outage repeats the warn and changes nothing.
    rt.client.emit("shardDisconnect", { code: 1006 }, 0);
    expect(warns().filter((l) => l.includes("gateway connection lost"))).toHaveLength(2);
    expect(await gauge()).toBe(0);
    // What the runbook promises for a 0 gauge: Discord tools answer platform_unavailable.
    expect(
      await H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: CHANNEL }),
    ).toMatchObject({
      ok: false,
      error: { code: "platform_unavailable", message: expect.stringContaining("gateway") },
    });

    // A client error is logged, not an unhandled event on the client's emitter.
    rt.client.emit("error", new Error("read ECONNRESET"));
    expect(warns().some((l) => l.includes("gateway error"))).toBe(true);

    rt.client.emit("shardResume", 12, 0);
    expect(out.some((l) => l.includes("gateway connection resumed"))).toBe(true);
    expect(out.some((l) => l.includes("gateway connection re-established"))).toBe(true);
    expect(await gauge()).toBe(1);
    // The bot serves meetings again.
    await joinDiscord();
  });

  it("keeps the gauge up when the gateway resumes within the grace", async () => {
    const out: string[] = [];
    await boot(
      { QUORUM_DISCORD_GATEWAY_GRACE_S: "0.1" },
      createLogger("info", (l) => out.push(l)),
    );
    rt.client.emit("shardDisconnect", { code: 1000 }, 0);
    rt.client.emit("shardReconnecting", 0);
    rt.client.emit("shardResume", 3, 0);
    await new Promise((r) => setTimeout(r, 130));
    expect(await gauge()).toBe(1);
    expect(out.some((l) => l.includes("reporting disconnected"))).toBe(false);
    await joinDiscord();
  });

  it("restores the gauge on a fresh ready after the session was invalidated", async () => {
    await boot({ QUORUM_DISCORD_GATEWAY_GRACE_S: "0.1" });
    // 4009: authentication timeout - discord.js re-identifies instead of resuming.
    rt.client.emit("shardDisconnect", { code: 4009 }, 0);
    await untilGauge(0);
    rt.client.emit("clientReady");
    expect(await gauge()).toBe(1);
    await joinDiscord();
  });

  it("never drops the gauge when the grace is turned off", async () => {
    await boot({ QUORUM_DISCORD_GATEWAY_GRACE_S: "0" });
    rt.client.emit("shardDisconnect", { code: 1006 }, 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(await gauge()).toBe(1);
    await joinDiscord();
  });
});

describe("discordAdapters factory", () => {
  const ctx = (env: Record<string, string>) => ({
    config: loadConfig(env),
    registry: new Registry(1000),
    log: silentLogger,
  });

  it("returns nothing without a token, an unreadable token or an unloadable runtime", async () => {
    expect(await discordAdapters(async () => fakeRuntime())(ctx({}))).toEqual({});
    expect(
      await discordAdapters(async () => fakeRuntime())(ctx({ QUORUM_DISCORD_TOKEN_FILE: "/nope" })),
    ).toEqual({});
    const tok = writeSecret(tempDir(), "t", "token");
    expect(
      await discordAdapters(async () => {
        throw new Error("Cannot find module '@snazzah/davey'");
      })(ctx({ QUORUM_DISCORD_TOKEN_FILE: tok })),
    ).toEqual({});
  });

  it("keeps the adapter registered when login fails", async () => {
    const rt0 = fakeRuntime();
    rt0.client.loginError = new Error("TOKEN_INVALID");
    const tok = writeSecret(tempDir(), "t", "token");
    const out = await discordAdapters(async () => rt0)(ctx({ QUORUM_DISCORD_TOKEN_FILE: tok }));
    expect(out.discord).toBeInstanceOf(DiscordAdapter);
    await new Promise((r) => setTimeout(r, 10));
    expect((out.discord as DiscordAdapter).isReady).toBe(false);
  });

  it("logs why a login could not connect, although the error has no message of its own", async () => {
    const rt0 = fakeRuntime();
    rt0.client.loginError = new AggregateError([new Error("connect ECONNREFUSED 192.0.2.1:443")]);
    const tok = writeSecret(tempDir(), "t", "token");
    const error = vi.fn();
    await discordAdapters(async () => rt0)({
      ...ctx({ QUORUM_DISCORD_TOKEN_FILE: tok }),
      log: { ...silentLogger, error },
    });
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith(expect.stringContaining("discord login failed"), {
        error: "connect ECONNREFUSED 192.0.2.1:443",
      }),
    );
  });
});
