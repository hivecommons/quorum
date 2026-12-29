import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { isIP } from "node:net";
import { connect as tlsConnect, type ConnectionOptions } from "node:tls";
import {
  Agent,
  Dispatcher1Wrapper,
  buildConnector,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici";
import { parseNoProxy } from "./noproxy.js";
import { openTunnel, type EgressProxy } from "./tunnel.js";
import { Socks5UdpSocket } from "./udp.js";

type Connect = buildConnector.connector;

/**
 * Hears why a TCP connection (undici or websocket) got no tunnel. The callers of fetch report only
 * that the service was unreachable, so the proxy's own reason is known nowhere else.
 */
export type TunnelFailureListener = (target: string, error: Error) => void;

/**
 * Sends quorum's outbound traffic through the proxy QUORUM_EGRESS_PROXY names (#378). Three kinds
 * of client need it, and none of them shares a setting:
 *  - undici: built-in fetch (transcription, TTS, Vexa REST) and Discord REST, by a dispatcher;
 *  - ws: the Discord gateway and voice websockets and the Vexa stream, by an http.Agent (ws.ts);
 *  - dgram: Discord voice audio, by a SOCKS5 UDP association (udp.ts). HTTP cannot carry it.
 * The discord.js packages have no option for the last two, so scripts/egress-shim.mjs points their
 * `ws` and `dgram` imports at ws.ts and dgram.ts when the bundle is built.
 */
export interface Egress {
  /** Opens undici's connections: a tunnel, or a direct one where NO_PROXY says so. */
  connect: Connect;
  /** For undici 8 clients that take a dispatcher of their own. */
  dispatcher: Dispatcher;
  /**
   * The same dispatcher for a client that brings an undici older than 8 (Discord REST: discord.js
   * depends on undici 6). Those drive a dispatcher with the handler interface undici 8 dropped,
   * and undici 8 refuses such a handler, so they get undici's own wrapper for it, see
   * LegacyDispatcher (#413).
   */
  legacyDispatcher: Dispatcher;
  /** The agent for a websocket URL, or undefined where NO_PROXY says to connect directly. */
  agentFor(url: string | URL): HttpAgent | undefined;
  /** A relayed UDP socket, or undefined when UDP does not go through the proxy. */
  udpSocket(): Socks5UdpSocket | undefined;
}

/**
 * undici 8's wrapper for clients of an older undici, which translates their handler interface.
 * One thing it leaves alone: undici 6's request() passes the `dispatcher` option it was called
 * with on to dispatch(), and undici 8 refuses that option there. It is taken out here.
 */
class LegacyDispatcher extends Dispatcher1Wrapper {
  override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    const rest = { ...options } as Dispatcher.DispatchOptions & { dispatcher?: unknown };
    delete rest.dispatcher;
    return super.dispatch(rest, handler);
  }
}

const HTTP_PORT = 80;
const HTTPS_PORT = 443;

/** An http.Agent whose connections are tunnels, with TLS to the target inside when `secure`. */
function tunnelAgent(
  proxy: EgressProxy,
  secure: boolean,
  onTunnelFailure?: TunnelFailureListener,
): HttpAgent {
  const agent = secure ? new HttpsAgent() : new HttpAgent();
  agent.createConnection = (options, callback) => {
    const host = options.host ?? "";
    const port = Number(options.port);
    openTunnel(proxy, { host, port }).then(
      (socket) => {
        if (!secure) {
          callback?.(null, socket);
          return;
        }
        const tls = options as ConnectionOptions;
        const servername = tls.servername ?? (isIP(host) ? "" : host);
        callback?.(null, tlsConnect({ ...tls, path: undefined, servername, socket }));
      },
      (err: Error) => {
        // Bracketed like the undici path's hostname, so one destination reads the same on both.
        onTunnelFailure?.(`${isIP(host) === 6 ? `[${host}]` : host}:${port}`, err);
        callback?.(err, undefined as never);
      },
    );
    return undefined;
  };
  return agent;
}

export function createEgress(
  proxy: EgressProxy,
  noProxy: string,
  onTunnelFailure?: TunnelFailureListener,
): Egress {
  const bypass = parseNoProxy(noProxy);
  const direct = buildConnector({});
  const connect: Connect = (options, callback) => {
    const secure = options.protocol === "https:";
    const host = options.hostname.replace(/^\[(.*)\]$/, "$1");
    const port = Number(options.port) || (secure ? HTTPS_PORT : HTTP_PORT);
    if (bypass(host, port)) {
      direct(options, callback);
      return;
    }
    openTunnel(proxy, { host, port }).then(
      (socket) => {
        if (secure) {
          direct({ ...options, httpSocket: socket }, callback);
        } else {
          callback(null, socket);
        }
      },
      (err: Error) => {
        onTunnelFailure?.(`${options.hostname}:${port}`, err);
        callback(err, null);
      },
    );
  };
  const plainAgent = tunnelAgent(proxy, false, onTunnelFailure);
  const secureAgent = tunnelAgent(proxy, true, onTunnelFailure);
  // "*" is the only NO_PROXY entry that can apply to voice UDP: the destination is a bare address
  // Discord hands out, and the socket exists before it is known here.
  const relaysUdp = proxy.protocol === "socks5" && !bypass("*", 0);
  const agent = new Agent({ connect });
  return {
    connect,
    dispatcher: agent,
    legacyDispatcher: new LegacyDispatcher(agent),
    agentFor(url) {
      const u = new URL(url);
      const secure = u.protocol === "wss:" || u.protocol === "https:";
      const port = Number(u.port) || (secure ? HTTPS_PORT : HTTP_PORT);
      if (bypass(u.hostname, port)) {
        return undefined;
      }
      return secure ? secureAgent : plainAgent;
    },
    udpSocket: () => (relaysUdp ? new Socks5UdpSocket(proxy) : undefined),
  };
}

type AgentClass = new (options: Record<string, unknown>) => object;

/** Where undici up to 7 keeps the dispatcher fetch uses; undici 8 fills it as well, with a
 * wrapper for the older interface, whichever major the bundled npm undici happens to be. */
const DISPATCHER_V1 = Symbol.for("undici.globalDispatcher.1");
/** The same for undici 8, whose dispatchers have another interface. */
const DISPATCHER_V2 = Symbol.for("undici.globalDispatcher.2");

let active: Egress | undefined;

/** The proxy in force in this process, if any. */
export function activeEgress(): Egress | undefined {
  return active;
}

/**
 * Makes `proxy` the way out for the whole process. Returns a function that undoes it.
 *
 * Node's built-in fetch is its own copy of undici. Up to undici 7 it shares the global dispatcher
 * slot with the npm package; undici 8 (Node 26) reads a second slot, which gets an agent of the
 * class Node itself put there.
 */
export function installEgress(
  proxy: EgressProxy,
  noProxy: string,
  onTunnelFailure?: TunnelFailureListener,
): () => void {
  const slots = globalThis as unknown as Record<symbol, object | undefined>;
  // Loads the built-in undici, which fills the slots the first time it is touched.
  void globalThis.Headers;
  const before = { active, v1: slots[DISPATCHER_V1], v2: slots[DISPATCHER_V2] };
  const egress = createEgress(proxy, noProxy, onTunnelFailure);
  setGlobalDispatcher(egress.dispatcher);
  if (before.v2) {
    const BuiltinAgent = before.v2.constructor as AgentClass;
    // Under NODE_USE_ENV_PROXY that class is the one that reads HTTPS_PROXY; the empty proxies
    // keep it from stacking a second proxy on this one.
    slots[DISPATCHER_V2] = new BuiltinAgent({
      connect: egress.connect,
      httpProxy: "",
      httpsProxy: "",
    });
  }
  active = egress;
  return () => {
    active = before.active;
    slots[DISPATCHER_V1] = before.v1;
    if (before.v2) {
      slots[DISPATCHER_V2] = before.v2;
    }
  };
}
