import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { isIPv6, type Socket as TcpSocket } from "node:net";
import {
  decodeEndpoint,
  encodeEndpoint,
  openUdpAssociation,
  type EgressProxy,
  type Endpoint,
} from "./tunnel.js";

/** RSV RSV FRAG, before the endpoint in every relayed datagram. */
const HEADER = Buffer.from([0, 0, 0]);
/** Datagrams held while the association is set up: keep-alives and IP discovery, never audio. */
const MAX_QUEUED = 64;

/** The proxy ended an association that was in use; the socket is dead and a new one is needed. */
export class EgressAssociationLostError extends Error {
  constructor() {
    super("the egress proxy closed the UDP association");
    this.name = "EgressAssociationLostError";
  }
}

/** The association for a new relay failed before any relay was established; it can be retried. */
export class EgressAssociationSetupError extends Error {
  constructor(cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(`the egress proxy UDP association failed to set up: ${why}`, { cause });
    this.name = "EgressAssociationSetupError";
  }
}

/**
 * The part of dgram.Socket @discordjs/voice uses (send, close, and the message, error and close
 * events), carried by a SOCKS5 UDP association. Sends made before the relay is known are queued:
 * VoiceUDPSocket sends its first keep-alive right after creating the socket.
 */
export class Socks5UdpSocket extends EventEmitter {
  private queue: Buffer[] = [];
  private control: TcpSocket | undefined;
  private udp: Socket | undefined;
  private relay: Endpoint | undefined;
  private closed = false;
  private closeEmitted = false;

  constructor(proxy: EgressProxy) {
    super();
    // A setup that never completes is its own failure: only an established relay can be "lost".
    this.associate(proxy).catch((err: unknown) => this.fail(new EgressAssociationSetupError(err)));
  }

  private async associate(proxy: EgressProxy): Promise<void> {
    const { control, relay } = await openUdpAssociation(proxy);
    this.control = control;
    control.on("close", () => this.fail(new EgressAssociationLostError()));
    // Nothing more is due on this connection; reading it is what notices the proxy closing it.
    control.resume();
    const { address } = await lookup(relay.host);
    if (this.closed) {
      control.destroy();
      return;
    }
    this.relay = { host: address, port: relay.port };
    this.udp = createSocket(isIPv6(address) ? "udp6" : "udp4");
    this.udp.on("error", (err) => this.fail(err));
    this.udp.on("message", (packet, from) => this.receive(packet, from));
    for (const packet of this.queue.splice(0)) {
      this.transmit(packet);
    }
  }

  private receive(packet: Buffer, from: RemoteInfo): void {
    // Only the relay may speak for the peer, and a fragment (FRAG != 0) cannot be used alone.
    if (from.address !== this.relay?.host || from.port !== this.relay.port || packet[2] !== 0) {
      return;
    }
    const source = decodeEndpoint(packet.subarray(HEADER.length));
    if (!source) {
      return;
    }
    const data = packet.subarray(HEADER.length + source.length);
    this.emit("message", data, {
      address: source.host,
      port: source.port,
      family: isIPv6(source.host) ? "IPv6" : "IPv4",
      size: data.length,
    });
  }

  private transmit(packet: Buffer): void {
    if (this.relay) {
      this.udp?.send(packet, this.relay.port, this.relay.host);
    }
  }

  send(data: Buffer, port: number, host: string): void {
    if (this.closed) {
      return;
    }
    const packet = Buffer.concat([HEADER, encodeEndpoint({ host, port }), data]);
    if (this.udp) {
      this.transmit(packet);
    } else if (this.queue.length < MAX_QUEUED) {
      this.queue.push(packet);
    }
  }

  private release(): void {
    this.closed = true;
    this.queue = [];
    this.control?.destroy();
    this.udp?.close();
    this.udp = undefined;
  }

  private fail(err: Error): void {
    if (this.closed) {
      return;
    }
    this.release();
    this.emit("error", err);
  }

  close(): void {
    if (!this.closed) {
      this.release();
    }
    // Once per socket, as dgram does, and also when close() follows a failure.
    if (!this.closeEmitted) {
      this.closeEmitted = true;
      process.nextTick(() => this.emit("close"));
    }
  }
}
