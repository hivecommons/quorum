import { createSocket as createDirectSocket } from "node:dgram";
import { once } from "node:events";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import type { Client } from "discord.js";
import { request } from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { main } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { loadDiscordRuntime } from "../src/discord/runtime.js";
import { createSocket } from "../src/egress/dgram.js";
import { activeEgress, installEgress } from "../src/egress/index.js";
import { parseNoProxy } from "../src/egress/noproxy.js";
import {
  decodeEndpoint,
  encodeEndpoint,
  openTunnel,
  openUdpAssociation,
} from "../src/egress/tunnel.js";
import {
  EgressAssociationLostError,
  EgressAssociationSetupError,
  Socks5UdpSocket,
} from "../src/egress/udp.js";
import { WebSocket } from "../src/egress/ws.js";
import type { RunningQuorum } from "../src/app.js";
import type { Logger } from "../src/log.js";
import { FakeProxy } from "./helpers/fakeProxy.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import { TOKEN, tempDir, until, writeSecret } from "./helpers/harness.js";

const portOf = (s: { address(): unknown }): number => (s.address() as AddressInfo).port;

describe("QUORUM_EGRESS_PROXY", () => {
  const parse = (url: string) => loadConfig({ QUORUM_EGRESS_PROXY: url }).egressProxy;

  it("is off when unset", () => {
    expect(loadConfig({})).toMatchObject({ egressProxy: undefined, noProxy: "" });
  });

  it("accepts http and socks5 URLs, with the scheme's default port", () => {
    expect(parse("http://proxy.test:3128")).toEqual({
      protocol: "http",
      host: "proxy.test",
      port: 3128,
    });
    expect(parse("http://proxy.test/")?.port).toBe(80);
    expect(parse("socks5://proxy.test")?.port).toBe(1080);
    expect(parse("socks5://[::1]:9050")).toEqual({ protocol: "socks5", host: "::1", port: 9050 });
  });

  it.each([
    "proxy.test:3128",
    "https://proxy.test",
    "socks4://proxy.test",
    "socks5://",
    "nonsense",
    "http://proxy.test/path",
  ])("refuses %s", (url) => {
    expect(() => parse(url)).toThrow(/QUORUM_EGRESS_PROXY must/);
  });

  it("refuses credentials without repeating them", () => {
    expect(() => parse("http://user:hunter2@proxy.test")).toThrow(
      /^QUORUM_EGRESS_PROXY must not carry credentials$/,
    );
  });

  it("reads NO_PROXY in either case", () => {
    expect(loadConfig({ NO_PROXY: "a.test", no_proxy: "b.test" }).noProxy).toBe("a.test");
    expect(loadConfig({ no_proxy: "b.test" }).noProxy).toBe("b.test");
  });
});

describe("parseNoProxy", () => {
  it.each([
    ["", "discord.com", 443, false],
    ["*", "discord.com", 443, true],
    ["svc.test", "svc.test", 80, true],
    ["svc.test", "TTS.svc.test.", 80, true],
    ["svc.test", "notsvc.test", 80, false],
    [".svc.test", "tts.svc.test", 80, true],
    [".svc.test", "svc.test", 80, false],
    ["*.svc.test", "tts.svc.test", 80, true],
    ["svc.test:8080", "svc.test", 8080, true],
    ["svc.test:8080", "svc.test", 80, false],
    ["a.test, svc.test", "svc.test", 80, true],
    ["10.0.0.0/8", "10.1.2.3", 80, true],
    ["10.0.0.0/8", "11.1.2.3", 80, false],
    ["10.0.0.0/8", "tts.test", 80, false],
    ["10.0.0.0/99", "10.1.2.3", 80, false],
    ["fd00::/8", "[fd00::1]", 80, true],
    ["10.1.2.3", "10.1.2.3", 80, true],
    ["fd00::1", "[fd00::1]", 80, true],
    ["[fd00::1]:80", "fd00::1", 80, true],
    ["[fd00::1]:80", "fd00::1", 81, false],
    ["fd00:0::5", "[fd00::5]", 80, true],
    ["[FD00:0:0::5]:80", "fd00::5", 80, true],
    ["fd00:0::5", "fd00::6", 80, false],
    ["fd00:0::5", "tts.test", 80, false],
    ["", "localhost", 80, true],
    ["", "127.0.0.2", 80, true],
    ["", "[::1]", 80, true],
  ])("%j sends %s:%d directly: %s", (list, host, port, expected) => {
    expect(parseNoProxy(list)(host, port)).toBe(expected);
  });
});

describe("SOCKS5 endpoints", () => {
  it.each(["192.0.2.7", "discord.com", "2001:db8::7", "::", "1:2:3:4:5:6:7:8"])(
    "round-trips %s",
    (host) => {
      const buf = encodeEndpoint({ host, port: 50_001 });
      expect(decodeEndpoint(buf)).toEqual({ host, port: 50_001, length: buf.length });
      expect(decodeEndpoint(buf.subarray(0, -1))).toBeUndefined();
    },
  );

  it("refuses what SOCKS5 cannot carry", () => {
    expect(() => encodeEndpoint({ host: "a".repeat(256), port: 1 })).toThrow(/too long/);
    expect(decodeEndpoint(Buffer.from([9, 0, 0, 0]))).toBeUndefined();
    expect(decodeEndpoint(Buffer.alloc(0))).toBeUndefined();
  });
});

describe.each(["http", "socks5"] as const)("through a %s proxy", (protocol) => {
  let proxy: FakeProxy;
  let target: Server;
  let uninstall: () => void;

  beforeEach(async () => {
    proxy = new FakeProxy(protocol);
    await proxy.start();
    target = createHttpServer((_req, res) => res.end("hello"));
    target.listen(0, "127.0.0.1");
    await once(target, "listening");
    proxy.routes.set("svc.test:80", portOf(target));
    uninstall = installEgress(proxy.address, "");
  });
  afterEach(async () => {
    uninstall();
    target.closeAllConnections();
    target.close();
    await proxy.stop();
  });

  it("carries built-in fetch and undici, naming the host to the proxy", async () => {
    expect(await (await fetch("http://svc.test/")).text()).toBe("hello");
    const res = await request("http://svc.test/", {
      dispatcher: activeEgress()?.dispatcher as never,
    });
    expect(await res.body.text()).toBe("hello");
    expect(new Set(proxy.asked)).toEqual(new Set(["svc.test:80"]));
    expect(proxy.asked.length).toBe(2);
  });

  // discord.js sends REST requests with its own undici 6, which drives the dispatcher it is given
  // with the handler interface undici 8 dropped. Only a real request shows that the two fit.
  it("carries Discord REST, whose undici is older than quorum's", async () => {
    const rt = await loadDiscordRuntime();
    const client = rt.createClient({ messageContent: false }) as unknown as Client;
    try {
      expect(client.rest.agent).toBe(activeEgress()?.legacyDispatcher);
      (client.rest.options as { api: string }).api = "http://svc.test";
      const body = (await client.rest.get("/gateway", { auth: false })) as ArrayBuffer;
      expect(Buffer.from(body).toString()).toBe("hello");
      expect(proxy.asked).toEqual(["svc.test:80"]);
    } finally {
      await client.destroy();
    }
  });

  it("carries websockets, keeping their options", async () => {
    const wss = new WebSocketServer({ server: target });
    const seen: unknown[] = [];
    wss.on("connection", (s, req) => {
      seen.push(req.headers["x-api-key"]);
      s.send("hi");
    });
    const ws = new WebSocket("ws://svc.test/ws", { headers: { "x-api-key": "k" } });
    const [data] = (await once(ws, "message")) as [Buffer];
    expect(data.toString()).toBe("hi");
    expect(seen).toEqual(["k"]);
    expect(proxy.asked).toEqual(["svc.test:80"]);
    ws.terminate();
    wss.close();
  });

  it("starts TLS to the target inside the tunnel, for fetch and wss", async () => {
    const hellos: Buffer[] = [];
    const tls = createTcpServer((s) => {
      s.on("error", () => undefined);
      s.once("data", (d) => {
        hellos.push(Buffer.from(d));
        s.destroy();
      });
    });
    tls.listen(0, "127.0.0.1");
    await once(tls, "listening");
    proxy.routes.set("secure.test:443", portOf(tls));
    await expect(fetch("https://secure.test/")).rejects.toThrow();
    const ws = new WebSocket("wss://secure.test/", [], { handshakeTimeout: 5000 });
    await once(ws, "error");
    expect(proxy.asked).toEqual(["secure.test:443", "secure.test:443"]);
    expect(hellos.length).toBe(2);
    for (const hello of hellos) {
      expect(hello[0]).toBe(0x16); // a TLS handshake record, with the target as SNI
      expect(hello.includes("secure.test")).toBe(true);
    }
    tls.close();
  });

  it("reports a destination the proxy refuses", async () => {
    await expect(fetch("http://blocked.test/")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/egress proxy refused blocked\.test:80/) },
    });
    const ws = new WebSocket("wss://blocked.test/");
    const [err] = (await once(ws, "error")) as [Error];
    expect(err.message).toMatch(/egress proxy refused blocked\.test:443/);
  });

  it("tells the listener why fetch or a websocket got no tunnel", async () => {
    const failures: [string, string][] = [];
    const undo = installEgress(proxy.address, "", (target, e) =>
      failures.push([target, e.message]),
    );
    await (await fetch("http://svc.test/")).text();
    expect(failures).toEqual([]);
    await expect(fetch("http://blocked.test/")).rejects.toThrow("fetch failed");
    for (const url of ["ws://blocked.test/", "wss://[2001:db8::1]/"]) {
      await once(new WebSocket(url), "error");
    }
    expect(failures).toEqual([
      ["blocked.test:80", expect.stringMatching(/egress proxy refused blocked\.test:80/)],
      ["blocked.test:80", expect.stringMatching(/egress proxy refused blocked\.test:80/)],
      ["[2001:db8::1]:443", expect.stringMatching(/egress proxy refused/)],
    ]);
    undo();
  });

  it("goes directly where NO_PROXY or loopback says so, and after uninstall", async () => {
    const port = portOf(target);
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("hello");
    expect(activeEgress()?.agentFor(`ws://127.0.0.1:${port}`)).toBeUndefined();
    expect(proxy.asked).toEqual([]);
    const undo = installEgress(proxy.address, "svc.test");
    // The name does not resolve, so a direct connection fails without the proxy hearing of it.
    await expect(fetch("http://svc.test/")).rejects.toThrow();
    expect(activeEgress()?.agentFor("wss://svc.test")).toBeUndefined();
    expect(proxy.asked).toEqual([]);
    undo();
    await (await fetch("http://svc.test/")).text();
    expect(proxy.asked).toEqual(["svc.test:80"]);
  });

  it("keeps what the target sent right behind the proxy's answer", async () => {
    proxy.early = "early";
    const socket = await openTunnel(proxy.address, { host: "svc.test", port: 80 });
    const [data] = (await once(socket, "data")) as [Buffer];
    expect(data.toString()).toBe("early");
    socket.destroy();
  });

  it("gives up on a proxy that does not answer, hangs up or is not there", async () => {
    const to = { host: "2001:db8::1", port: 80 };
    proxy.scripted = Buffer.alloc(0);
    await expect(openTunnel(proxy.address, to, 50)).rejects.toThrow(/did not answer within 50 ms/);
    proxy.scripted = Buffer.from("\u0005");
    await expect(openTunnel(proxy.address, to)).rejects.toThrow();
    const gone = createTcpServer().listen(0, "127.0.0.1");
    await once(gone, "listening");
    const port = portOf(gone);
    gone.close();
    await once(gone, "close");
    await expect(openTunnel({ protocol, host: "127.0.0.1", port }, to)).rejects.toThrow(
      /ECONNREFUSED/,
    );
  });
});

describe("SOCKS5 handshake", () => {
  it.each([
    [[4, 0], /does not speak SOCKS5/],
    [[5, 0xff], /requires SOCKS5 authentication/],
    [[5, 0, 5, 7, 0], /refused svc\.test:80: command not supported/],
    [[5, 0, 5, 99, 0], /refused svc\.test:80: reply 99/],
    [[5, 0, 5, 0, 0, 9, 0], /malformed/],
    [[5, 0, 5, 0], /closed the connection in the handshake/],
  ])("turns %j into an error", async (bytes, message) => {
    const proxy = new FakeProxy("socks5");
    await proxy.start();
    proxy.scripted = Buffer.from(bytes);
    await expect(openTunnel(proxy.address, { host: "svc.test", port: 80 })).rejects.toThrow(
      message,
    );
    await proxy.stop();
  });
});

describe("voice UDP", () => {
  const VOICE = "198.51.100.4";
  const VOICE_PORT = 50_000;
  let proxy: FakeProxy;
  const cleanups: (() => unknown)[] = [];

  beforeEach(async () => {
    proxy = new FakeProxy("socks5");
    await proxy.start();
  });
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
    await proxy.stop();
  });

  /** A UDP echo server standing in for Discord's voice server. */
  async function echo(): Promise<void> {
    const server = createDirectSocket("udp4");
    server.on("message", (m, from) => server.send(Buffer.concat([m, m]), from.port, from.address));
    server.bind(0, "127.0.0.1");
    await once(server, "listening");
    proxy.routes.set(`${VOICE}:${VOICE_PORT}`, server.address().port);
    cleanups.push(() => server.close());
  }

  it("relays both ways, holding what is sent before the relay is ready", async () => {
    await echo();
    cleanups.push(installEgress(proxy.address, ""));
    const socket = createSocket("udp4");
    expect(socket).toBeInstanceOf(Socks5UdpSocket);
    socket.send(Buffer.from("ab"), VOICE_PORT, VOICE);
    expect(proxy.associations.length).toBe(0);
    const [first, from] = (await once(socket, "message")) as [Buffer, unknown];
    expect(first.toString()).toBe("abab");
    expect(from).toEqual({ address: "203.0.113.9", port: 50_000, family: "IPv4", size: 4 });
    socket.send(Buffer.from("c"), VOICE_PORT, VOICE);
    expect(((await once(socket, "message")) as [Buffer])[0].toString()).toBe("cc");
    expect(proxy.relayed).toEqual([`${VOICE}:${VOICE_PORT}`, `${VOICE}:${VOICE_PORT}`]);

    const control = proxy.associations[0]?.control;
    let closes = 0;
    (socket as Socks5UdpSocket).on("close", () => closes++);
    socket.close();
    await once(socket, "close");
    await until(() => control?.destroyed === true);
    socket.send(Buffer.from("late"), VOICE_PORT, VOICE); // dropped, not thrown
    socket.close(); // idempotent, and "close" is not emitted again
    await new Promise((resolve) => setImmediate(resolve));
    expect(closes).toBe(1);
    expect(proxy.relayed.length).toBe(2);
  });

  it("ignores fragments, malformed datagrams and anyone but the relay", async () => {
    await echo();
    const socket = new Socks5UdpSocket(proxy.address);
    cleanups.push(() => socket.close());
    const got: string[] = [];
    socket.on("message", (m: Buffer) => got.push(m.toString()));
    socket.send(Buffer.from("a"), VOICE_PORT, VOICE);
    await until(() => got.length === 1);
    const inner = (socket as unknown as { udp: ReturnType<typeof createDirectSocket> }).udp;
    const { port } = inner.address();
    const relay = proxy.associations[0]?.relay;
    const packet = (frag: number): Buffer =>
      Buffer.concat([
        Buffer.from([0, 0, frag]),
        encodeEndpoint({ host: "::1", port: 1 }),
        Buffer.from("x"),
      ]);
    const stranger = createDirectSocket("udp4");
    cleanups.push(() => stranger.close());
    stranger.send(packet(0), port, "127.0.0.1");
    relay?.send(packet(1), port, "127.0.0.1");
    relay?.send(Buffer.from([0, 0, 0, 9]), port, "127.0.0.1");
    socket.send(Buffer.from("b"), VOICE_PORT, VOICE);
    await until(() => got.length >= 2);
    expect(got).toEqual(["aa", "bb"]);
    relay?.send(packet(0), port, "127.0.0.1");
    await until(() => got.length === 3);
    expect(got[2]).toBe("x");
  });

  it("uses the proxy's own address when the reply names none", async () => {
    proxy.boundHost = "0.0.0.0";
    const { control, relay } = await openUdpAssociation(proxy.address);
    expect(relay.host).toBe("127.0.0.1");
    control.destroy();
  });

  it("fails once when the proxy refuses or ends the association", async () => {
    const lost = new Socks5UdpSocket(proxy.address);
    lost.send(Buffer.from("a"), VOICE_PORT, VOICE);
    await until(() => proxy.relayed.length === 1);
    proxy.associations[0]?.control.destroy();
    expect((await once(lost, "error"))[0]).toBeInstanceOf(EgressAssociationLostError);
    const closed = once(lost, "close");
    lost.close();
    await closed;

    proxy.scripted = Buffer.from([5, 0, 5, 7, 0]);
    const refused = new Socks5UdpSocket(proxy.address);
    const failure = ((await once(refused, "error")) as [Error])[0];
    expect(failure).toBeInstanceOf(EgressAssociationSetupError);
    expect(failure.message).toBe(
      "the egress proxy UDP association failed to set up: " +
        "egress proxy refused a UDP relay: command not supported",
    );
  });

  it("drops an association that arrives after close, and bounds the queue", async () => {
    const socket = new Socks5UdpSocket(proxy.address);
    for (let i = 0; i < 100; i++) socket.send(Buffer.from("a"), VOICE_PORT, VOICE);
    expect((socket as unknown as { queue: Buffer[] }).queue.length).toBe(64);
    socket.close();
    await until(() => proxy.associations[0]?.control.destroyed === true);
    expect(proxy.relayed).toEqual([]);
  });

  it("stays direct without a proxy, through an HTTP one, and under NO_PROXY=*", () => {
    const direct = (): boolean => {
      const s = createSocket("udp4");
      s.close();
      return !(s instanceof Socks5UdpSocket);
    };
    expect(direct()).toBe(true);
    cleanups.push(installEgress({ ...proxy.address, protocol: "http" }, ""));
    expect(direct()).toBe(true);
    cleanups.push(installEgress(proxy.address, "*"));
    expect(direct()).toBe(true);
  });
});

describe("quorum serve and probe", () => {
  const out: string[] = [];
  const err: string[] = [];
  const logs: { level: string; msg: string; fields: Record<string, unknown> | undefined }[] = [];
  const log = (level: string) => (msg: string, fields?: Record<string, unknown>) =>
    void logs.push({ level, msg, fields });
  const logger: Logger = {
    debug: log("debug"),
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
  };
  const io = (env: Record<string, string>) => ({
    out: (s: string) => void out.push(s),
    err: (s: string) => void err.push(s),
    env,
    logger,
    adapters: async () => ({}),
  });
  beforeEach(() => {
    for (const a of [out, err, logs]) a.length = 0;
  });

  it("reaches Vexa's REST API and /ws only through the proxy, until closed", async () => {
    const fake = new FakeVexa();
    await fake.start();
    const proxy = new FakeProxy("http");
    await proxy.start();
    proxy.routes.set("vexa.test:80", Number(new URL(fake.url).port));
    const dir = tempDir();
    const running = (await main(
      ["serve"],
      io({
        QUORUM_LISTEN: "127.0.0.1:0",
        QUORUM_TOKEN_FILE: writeSecret(dir, "token", TOKEN),
        QUORUM_VEXA_URL: "http://vexa.test",
        QUORUM_VEXA_API_KEY_FILE: writeSecret(dir, "vexa", fake.apiKey),
        QUORUM_DISCORD_TOKEN_FILE: writeSecret(dir, "discord", "discord-token"),
        QUORUM_EGRESS_PROXY: proxy.url,
        QUORUM_JOIN_NOTICE: "off",
      }),
    )) as RunningQuorum;
    try {
      const health = (await (await fetch(`${running.url}/healthz`)).json()) as {
        capabilities: Record<string, boolean>;
      };
      expect(health.capabilities.egress_proxy).toBe(true);
      await running.quorum.join({
        url: "https://meet.google.com/abc-defg-hij",
        display_name: "Betty",
      });
      await until(() => fake.sockets.size === 1);
      expect(proxy.asked.length).toBeGreaterThanOrEqual(2);
      expect(new Set(proxy.asked)).toEqual(new Set(["vexa.test:80"]));
      expect(logs).toContainEqual({
        level: "info",
        msg: "outbound connections go through the egress proxy",
        fields: proxy.address,
      });
      expect(logs.some((l) => l.level === "warn" && l.msg.includes("voice audio"))).toBe(true);
    } finally {
      await running.close();
      await proxy.stop();
      await fake.stop();
    }
    expect(activeEgress()).toBeUndefined();
  });

  it("logs, for serve, and prints, for probe, why the proxy gave no tunnel", async () => {
    const proxy = new FakeProxy("http");
    await proxy.start();
    const dir = tempDir();
    const env = {
      QUORUM_LISTEN: "127.0.0.1:0",
      QUORUM_TOKEN_FILE: writeSecret(dir, "token", TOKEN),
      QUORUM_EGRESS_PROXY: proxy.url,
    };
    const running = (await main(["serve"], io(env))) as RunningQuorum;
    const failures = async (): Promise<string | undefined> => {
      const res = await fetch(`${running.url}/metrics`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      return /^quorum_egress_tunnel_failures_total (\d+)$/m.exec(await res.text())?.[1];
    };
    try {
      expect(await failures()).toBe("0");
      await expect(fetch("http://blocked.test/")).rejects.toThrow();
      expect(await failures()).toBe("1");
      expect(logs).toContainEqual({
        level: "warn",
        msg: "egress proxy tunnel failed",
        fields: {
          target: "blocked.test:80",
          error: expect.stringMatching(/egress proxy refused blocked\.test:80/),
        },
      });
      await once(new WebSocket("wss://blocked.test/"), "error");
      expect(await failures()).toBe("2");
    } finally {
      await running.close();
    }
    const key = writeSecret(dir, "vexa", "key");
    const target = "a=https://meet.google.com/abc-defg-hij";
    const args = ["--vexa-url", "http://blocked.test", "--vexa-key-file", key, "--target", target];
    await main(["probe", ...args], io(env));
    expect(err.join("")).toMatch(/quorum probe: no tunnel to blocked\.test:80: .*refused/);
    await proxy.stop();
  });

  it("leaves nothing installed when serve cannot start or the setting is wrong", async () => {
    const QUORUM_EGRESS_PROXY = "socks5://proxy.test";
    expect(await main(["serve"], io({ QUORUM_EGRESS_PROXY }))).toBe(1);
    expect(activeEgress()).toBeUndefined();
    expect(await main(["probe"], io({ QUORUM_EGRESS_PROXY }))).toBe(2);
    expect(activeEgress()).toBeUndefined();
    err.length = 0;
    expect(await main(["serve"], io({ QUORUM_EGRESS_PROXY: "ftp://x" }))).toBe(2);
    expect(await main(["probe"], io({ QUORUM_EGRESS_PROXY: "ftp://x" }))).toBe(2);
    expect(err.length).toBe(2);
    for (const line of err) expect(line).toContain("QUORUM_EGRESS_PROXY must be");
  });
});
